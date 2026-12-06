// backend/modules/worker/monoPipeline.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Single-channel (mono) AI processing pipeline for CMS conferences and 1-leg SIPREC calls.
 * Runs Sherpa-ONNX speaker diarization, voice biometrics attribution (with Rolling Enrollment
 * disabled on multi-speaker/conference calls), and burst-offload Whisper ASR transcription.
 */

import { createLogger } from '../../core/logger.js'
import { diarizeWavFile } from '../../integrations/sherpa-engine.js'
import { transcribeWithBurstOffload } from '../external-asr/index.js'
import { alignTranscriptWithSpeakers, groupSegmentsBySpeaker } from './diarizationAligner.js'
import { updateProcessingStage } from './queueQueries.js'
import { identifyAndEnrollCallSpeakers } from '../biometrics/index.js'

const log = createLogger('CMS-PIPELINE')

/**
 * @typedef {Object} MonoPipelineResult
 * @property {any[]} enrichedSegments
 * @property {Map<any, any>} mergedIdentityMap
 * @property {string} detectedLanguage
 * @property {string} fallbackPlainText
 */

/**
 * Executes stages `[2/5]` (diarization), `[3/5]` (voice biometrics), and `[4/5]` (ASR + alignment)
 * on a 16kHz mono PCM WAV file.
 *
 * @param {Object} params
 * @param {string|number} params.jobId - Active `processing_jobs.id`.
 * @param {Object} params.call - Call record (`id`, `call_type`, `duration_sec`).
 * @param {Object[]} params.participants - Existing `call_participants` rows from DB.
 * @param {string} params.mono16kPath - Path to the normalized 16kHz mono PCM WAV file.
 * @param {string} params.tempDir - Temporary working directory for the job.
 * @param {Record<string, any>} params.stageTimingsMs - Mutable stage telemetry map updated in place.
 * @returns {Promise<MonoPipelineResult>}
 */
export async function runMonoPipeline({ jobId, call, participants, mono16kPath, tempDir, stageTimingsMs }) {
  const callId = call.id
  /** @type {Map<any, any>} */
  const mergedIdentityMap = new Map()

  // Stage [2/5]: VAD and speaker diarization on the single mono mix
  let stageStart = Date.now()
  log.info(`[callId=${callId}] [2/5] Starting VAD and speaker diarization (Sherpa-ONNX)...`)
  await updateProcessingStage(jobId, 'diarization', stageTimingsMs)

  let diarized
  try {
    diarized = await diarizeWavFile(mono16kPath)
  } catch (err) {
    throw new Error(`[callId=${callId}] Diarization failed: ${err?.message || err}`)
  }

  const speakerStats = groupSegmentsBySpeaker(diarized)
  stageTimingsMs.diarization = Date.now() - stageStart
  log.info(`[callId=${callId}] [2/5] Diarization completed in ${(stageTimingsMs.diarization / 1000).toFixed(1)}s (speakers=${speakerStats.size}, segments=${diarized.length}).`)

  // Stage [3/5]: Identify speakers; disable Rolling Enrollment if multiple speakers share the mono track
  stageStart = Date.now()
  log.info(`[callId=${callId}] [3/5] Starting voice biometrics...`)
  await updateProcessingStage(jobId, 'biometrics', stageTimingsMs)
  const isMonoConference = call.call_type === 'conference' || speakerStats.size > 1 || participants.length > 2

  const rolesKnown = participants.some((p) => p.channel_role === 'mixed')
  const speakerIdentityMap =
    speakerStats.size > 0
      ? await identifyAndEnrollCallSpeakers(speakerStats, mono16kPath, tempDir, participants, {
          channelRole: rolesKnown ? 'mixed' : null,
          allowEnrollment: !isMonoConference,
        })
      : new Map()

  for (const [k, v] of speakerIdentityMap.entries()) mergedIdentityMap.set(k, v)
  stageTimingsMs.biometrics = Date.now() - stageStart

  // Stage [4/5]: Transcribe mono audio and align utterances with diarized speakers
  stageStart = Date.now()
  log.info(`[callId=${callId}] [4/5] Starting speech recognition (Whisper)...`)
  await updateProcessingStage(jobId, 'asr', stageTimingsMs)
  const whisperResult = await transcribeWithBurstOffload(mono16kPath, { language: 'ru', callId, durationSec: call.duration_sec, callType: call.call_type })
  const enrichedSegments = alignTranscriptWithSpeakers(whisperResult.segments, diarized, speakerIdentityMap)
  stageTimingsMs.asr = Date.now() - stageStart
  stageTimingsMs.asr_provider = whisperResult.provider || 'local_whisper'

  if (diarized.length === 0 && whisperResult.segments.length > 0) {
    log.warn(`[callId=${callId}] Diarization didn't find speakers, but ASR recognized ${whisperResult.segments.length} utterances — saving without participant attribution.`)
  }

  log.info(`[callId=${callId}] [4/5] Whisper completed in ${(stageTimingsMs.asr / 1000).toFixed(1)}s (utterances=${enrichedSegments.length}).`)

  return { enrichedSegments, mergedIdentityMap, detectedLanguage: whisperResult.language || 'ru', fallbackPlainText: whisperResult.text }
}
