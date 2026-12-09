// backend/modules/worker/oneOnOnePipeline.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Dual-channel (`near_end` / `far_end`) AI processing pipeline for point-to-point (`1on1`) calls.
 * Runs independent VAD/diarization per channel, performs speaker identification and Rolling Enrollment,
 * resolves cross-channel duplicate biometric attributions, and executes parallel ASR transcription.
 */

import { createLogger } from '../../core/logger.js'
import { detectSpeechSegmentsWavFile } from '../../integrations/sherpa-engine.js'
import { transcribeWithBurstOffload } from '../external-asr/index.js'
import { identifyAndEnrollCallSpeakers } from '../biometrics/index.js'
import { alignTranscriptWithSpeakers, groupSegmentsBySpeaker } from './diarizationAligner.js'
import { updateProcessingStage } from './queueQueries.js'

const log = createLogger('1ON1-PIPELINE')
const CROSS_CHANNEL_BIO_MARGIN = 0.04
const FAR_CHANNEL_KEY_OFFSET = 100
/** @type {{ text: string, language: string, segments: any[], provider: 'external_gpu'|'local_whisper' }} */
const EMPTY_WHISPER_RESULT = { text: '', language: 'ru', segments: [], provider: 'local_whisper' }

function isNearRole(role) {
  return role === 'near_end' || role === 'nearend'
}

function isFarRole(role) {
  return role === 'far_end' || role === 'farend'
}

/** Collapses all VAD/diarization intervals on an isolated single-party channel into speaker index `0`. */
function collapseToSingleSpeaker(segments) {
  return segments.map((s) => ({ ...s, speaker: 0 }))
}

/**
 * Prevents the same employee from being attributed to both `near_end` and `far_end` channels
 * due to acoustic bleed/crosstalk. Prefers CUCM-confirmed bindings over pure biometrics,
 * or keeps the channel with a `>= CROSS_CHANNEL_BIO_MARGIN` similarity lead.
 */
function resolveCrossChannelDuplicateSpeaker(callId, nearIdentityMap, farIdentityMap) {
  const nearId = nearIdentityMap.get(0)
  const farId = farIdentityMap.get(0)

  if (!nearId || !farId || !nearId.employeeId || !farId.employeeId) {
    return
  }
  if (Number(nearId.employeeId) !== Number(farId.employeeId)) {
    return
  }

  const nearIsBio = nearId.identificationSrc === 'biometrics'
  const farIsBio = farId.identificationSrc === 'biometrics'

  if (!nearIsBio && farIsBio && farId.fallbackIdentity) {
    log.warn(`[callId=${callId}] Duplicate employeeId=${nearId.employeeId}: keeping the primary near_end (${nearId.fullName}), rolling back far_end to "${farId.fallbackIdentity.fullName}".`)
    farIdentityMap.set(0, { ...farId.fallbackIdentity })
    return
  }
  if (nearIsBio && !farIsBio && nearId.fallbackIdentity) {
    log.warn(`[callId=${callId}] Duplicate employeeId=${nearId.employeeId}: keeping the primary far_end (${farId.fullName}), rolling back near_end to "${nearId.fallbackIdentity.fullName}".`)
    nearIdentityMap.set(0, { ...nearId.fallbackIdentity })
    return
  }

  const nearSim = Number(nearId.similarity || 0)
  const farSim = Number(farId.similarity || 0)

  if (nearSim - farSim >= CROSS_CHANNEL_BIO_MARGIN && farId.fallbackIdentity) {
    log.warn(`[callId=${callId}] Biometric duplicate employeeId=${nearId.employeeId} (${nearSim} vs ${farSim}): near_end wins, rolling back far_end to "${farId.fallbackIdentity.fullName}".`)
    farIdentityMap.set(0, { ...farId.fallbackIdentity })
    return
  }

  if (farSim - nearSim >= CROSS_CHANNEL_BIO_MARGIN && nearId.fallbackIdentity) {
    log.warn(`[callId=${callId}] Biometric duplicate employeeId=${nearId.employeeId} (${farSim} vs ${nearSim}): far_end wins, rolling back near_end to "${nearId.fallbackIdentity.fullName}".`)
    nearIdentityMap.set(0, { ...nearId.fallbackIdentity })
    return
  }

  log.warn(`[callId=${callId}] Contested biometric duplicate employeeId=${nearId.employeeId} (${nearSim} vs ${farSim}): rolling back both channels to CUCM base labels.`)
  if (nearId.fallbackIdentity) nearIdentityMap.set(0, { ...nearId.fallbackIdentity })
  if (farId.fallbackIdentity) farIdentityMap.set(0, { ...farId.fallbackIdentity })
}

/** Partitions `call_participants` into `nearParticipants` and `farParticipants` by explicit `channel_role` or positional fallback. */
function splitParticipantsByChannel(participants) {
  const near = participants.filter((p) => isNearRole(p.channel_role))
  const far = participants.filter((p) => isFarRole(p.channel_role))
  if (near.length > 0 || far.length > 0) {
    return { nearParticipants: near, farParticipants: far, rolesKnown: true }
  }
  return {
    nearParticipants: participants.slice(0, 1),
    farParticipants: participants.slice(1),
    rolesKnown: false,
  }
}
/**
 * @typedef {Object} OneOnOnePipelineResult
 * @property {any[]} enrichedSegments
 * @property {Map<number, any>} mergedIdentityMap
 * @property {string} detectedLanguage
 * @property {string} fallbackPlainText
 */

/**
 * Executes stages `[2/5]` (per-channel diarization), `[3/5]` (biometric identification & Rolling Enrollment),
 * and `[4/5]` (parallel near/far ASR transcription) for a stereo `1on1` call.
 *
 * @param {Object} params
 * @param {string|number} params.jobId - Active `processing_jobs.id`.
 * @param {Object} params.call - Call record (`id`, `callee_dn`, `duration_sec`, `call_type`).
 * @param {Object[]} params.participants - Existing `call_participants` rows from DB.
 * @param {string} params.leftPath - Path to the 16kHz mono WAV for `near_end` (left channel).
 * @param {string} params.rightPath - Path to the 16kHz mono WAV for `far_end` (right channel).
 * @param {string} params.tempDir - Temporary working directory for the job.
 * @param {Record<string, any>} params.stageTimingsMs - Mutable stage telemetry map updated in place.
 * @returns {Promise<OneOnOnePipelineResult>}
 */
export async function runOneOnOnePipeline({ jobId, call, participants, leftPath, rightPath, tempDir, stageTimingsMs }) {
  const callId = call.id
  /** @type {Map<number, any>} */
  const mergedIdentityMap = new Map()

  // Stage [2/5]: Run VAD/diarization separately on near_end and far_end channels
  let stageStart = Date.now()
  log.info(`[callId=${callId}] [2/5] VAD and diarization of 1-on-1 near_end and far_end channels (Sherpa-ONNX)...`)
  await updateProcessingStage(jobId, 'diarization', stageTimingsMs)

  let nearDiarizedRaw
  let farDiarizedRaw
  try {
    nearDiarizedRaw = await detectSpeechSegmentsWavFile(leftPath)
  } catch (err) {
    throw new Error(`[callId=${callId}] VAD segmentation of near_end failed: ${err?.message || err}`)
  }
  try {
    farDiarizedRaw = await detectSpeechSegmentsWavFile(rightPath)
  } catch (err) {
    throw new Error(`[callId=${callId}] VAD segmentation of far_end failed: ${err?.message || err}`)
  }

  const nearDiarized = collapseToSingleSpeaker(nearDiarizedRaw)
  const farDiarized = collapseToSingleSpeaker(farDiarizedRaw)

  const nearStats = groupSegmentsBySpeaker(nearDiarized)
  const farStats = groupSegmentsBySpeaker(farDiarized)
  stageTimingsMs.diarization = Date.now() - stageStart
  log.info(`[callId=${callId}] [2/5] 1-on-1 diarization completed in ${(stageTimingsMs.diarization / 1000).toFixed(1)}s (near=${nearDiarized.length}, far=${farDiarized.length}).`)

  // Stage [3/5]: Identify both channels and resolve any crosstalk-induced duplicate employee match
  stageStart = Date.now()
  log.info(`[callId=${callId}] [3/5] Participant identification 1-on-1 (CUCM + biometrics)...`)
  await updateProcessingStage(jobId, 'biometrics', stageTimingsMs)

  const { nearParticipants, farParticipants, rolesKnown } = splitParticipantsByChannel(participants)
  const fallbackFarLabel = farParticipants.at(0)?.display_name || (farParticipants.at(0)?.dn ? `line ${farParticipants.at(0).dn}` : call.callee_dn ? `line ${call.callee_dn}` : '')

  const nearIdentityMap =
    nearStats.size > 0
      ? await identifyAndEnrollCallSpeakers(nearStats, leftPath, tempDir, nearParticipants, {
          channelRole: rolesKnown ? 'near_end' : null,
          allowEnrollment: true,
        })
      : new Map()

  const farIdentityMap =
    farStats.size > 0
      ? await identifyAndEnrollCallSpeakers(farStats, rightPath, tempDir, farParticipants, {
          channelRole: rolesKnown ? 'far_end' : null,
          allowEnrollment: true,
          fallbackLineLabel: fallbackFarLabel,
        })
      : new Map()

  resolveCrossChannelDuplicateSpeaker(callId, nearIdentityMap, farIdentityMap)

  for (const [k, v] of nearIdentityMap.entries()) mergedIdentityMap.set(k, v)
  for (const [k, v] of farIdentityMap.entries()) mergedIdentityMap.set(k + FAR_CHANNEL_KEY_OFFSET, v)

  stageTimingsMs.biometrics = Date.now() - stageStart
  const recognizedNames = Array.from(mergedIdentityMap.values())
    .map((v) => v.fullName)
    .join(', ')
  log.info(`[callId=${callId}] [3/5] 1-on-1 identification completed in ${(stageTimingsMs.biometrics / 1000).toFixed(1)}s (participants: ${recognizedNames || 'not determined'}).`)

  // Stage [4/5]: Transcribe both channels concurrently and merge chronologically
  stageStart = Date.now()
  log.info(`[callId=${callId}] [4/5] Parallel transcription of 1-on-1 near_end and far_end channels (Whisper)...`)
  await updateProcessingStage(jobId, 'asr', stageTimingsMs)

  const [nearSettled, farSettled] = await Promise.allSettled([
    nearDiarized.length > 0 ? transcribeWithBurstOffload(leftPath, { language: 'ru', callId, durationSec: call.duration_sec, callType: call.call_type }) : Promise.resolve(EMPTY_WHISPER_RESULT),
    farDiarized.length > 0 ? transcribeWithBurstOffload(rightPath, { language: 'ru', callId, durationSec: call.duration_sec, callType: call.call_type }) : Promise.resolve(EMPTY_WHISPER_RESULT),
  ])

  if (nearSettled.status === 'rejected') {
    log.error(`[callId=${callId}] Whisper near_end failed:`, nearSettled.reason?.message || nearSettled.reason)
  }
  if (farSettled.status === 'rejected') {
    log.error(`[callId=${callId}] Whisper far_end failed:`, farSettled.reason?.message || farSettled.reason)
  }

  const nearWhisper = nearSettled.status === 'fulfilled' ? nearSettled.value : EMPTY_WHISPER_RESULT
  const farWhisper = farSettled.status === 'fulfilled' ? farSettled.value : EMPTY_WHISPER_RESULT

  const nearAligned = alignTranscriptWithSpeakers(nearWhisper.segments, nearDiarized, nearIdentityMap)
  const farAligned = alignTranscriptWithSpeakers(farWhisper.segments, farDiarized, farIdentityMap).map((s) => ({ ...s, spkIdx: (s.spkIdx ?? 0) + FAR_CHANNEL_KEY_OFFSET }))

  const enrichedSegments = [...nearAligned, ...farAligned].sort((a, b) => a.startSec - b.startSec).map((seg, idx) => ({ ...seg, segmentIndex: idx }))
  const detectedLanguage = nearWhisper.language || farWhisper.language || 'ru'
  const fallbackPlainText = [nearWhisper.text, farWhisper.text].filter(Boolean).join('\n')

  stageTimingsMs.asr = Date.now() - stageStart
  stageTimingsMs.asr_provider = nearWhisper.provider === 'external_gpu' || farWhisper.provider === 'external_gpu' ? 'external_gpu' : 'local_whisper'
  log.info(`[callId=${callId}] [4/5] Whisper 1-on-1 completed in ${(stageTimingsMs.asr / 1000).toFixed(1)}s (near=${nearAligned.length}, far=${farAligned.length}, total segments=${enrichedSegments.length}).`)

  return { enrichedSegments, mergedIdentityMap, detectedLanguage, fallbackPlainText }
}
