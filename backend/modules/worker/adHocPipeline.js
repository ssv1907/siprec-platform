// backend/modules/worker/adHocPipeline.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Multi-track AI processing pipeline for CUCM Ad-Hoc conferences.
 * Executes parallel diarization and speaker attribution across individual near-end leg WAVs
 * and the master far-end bridge mix, transcribes tracks with bounded concurrency,
 * deduplicates bridge echo against near-end speech, and cleans up temporary track bundles.
 */

import { createLogger } from '../../core/logger.js'
import { diarizeWavFile } from '../../integrations/sherpa-engine.js'
import { transcribeWithBurstOffload } from '../external-asr/index.js'
import { identifyAndEnrollCallSpeakers } from '../biometrics/index.js'
import { cleanupAdHocBundle, createAsyncSemaphore, isDuplicateOfNearSegments, loadAdHocManifest, resolveNearOwnerParticipant, WHISPER_CONCURRENCY, WHISPER_TASK_TIMEOUT_MS } from './adHocHelpers.js'
import { alignTranscriptWithSpeakers, groupSegmentsBySpeaker } from './diarizationAligner.js'
import { updateProcessingStage } from './queueQueries.js'

const log = createLogger('ADHOC-PIPELINE')

/**
 * Runs stages `[2/5]` (diarization), `[3/5]` (speaker identification without enrollment),
 * and `[4/5]` (ASR transcription + echo deduplication) for an Ad-Hoc conference call.
 *
 * @param {Object} params
 * @param {string|number} params.jobId - Active `processing_jobs.id`.
 * @param {Object} params.call - Call record (`id`, `work_wav_path`, `duration_sec`, `call_type`).
 * @param {Object[]} params.participants - Existing `call_participants` rows from DB.
 * @param {string} params.mono16kPath - Fallback centered 16kHz mono WAV path when `masterFarPath` is absent.
 * @param {string} params.tempDir - Temporary working directory for the job.
 * @param {Record<string, any>} params.stageTimingsMs - Mutable stage telemetry map updated in place.
 * @returns {Promise<Record<string, any>>}
 */
export async function runAdHocPipeline({ jobId, call, participants, mono16kPath, tempDir, stageTimingsMs }) {
  const callId = call.id
  /** @type {Map<string, any>} */
  const mergedIdentityMap = new Map()
  const { manifestPath, data: manifest } = await loadAdHocManifest(call.work_wav_path, log, callId)

  const nearTracks = Array.isArray(manifest?.nearTracks) ? manifest.nearTracks : []
  const masterFarPath = manifest?.masterFarPath || mono16kPath

  try {
    // Stage [2/5]: Diarize each near-end leg track in parallel and the master conference bridge track
    let stageStart = Date.now()
    log.info(`[callId=${callId}] [2/5] VAD and diarization of the ad-hoc conference (nearTracks=${nearTracks.length}, far=${masterFarPath ? 'yes' : 'no'})...`)
    await updateProcessingStage(jobId, 'diarization', stageTimingsMs)

    const nearSettled = await Promise.allSettled(
      nearTracks.map(async (track, trackIdx) => {
        const diarized = await diarizeWavFile(track.path)
        if (diarized.length === 0) {
          log.warn(`[callId=${callId}] Diarization of ad-hoc near-track #${trackIdx} did not detect speech.`)
          return null
        }
        return { trackIdx, track, diarized, stats: groupSegmentsBySpeaker(diarized), idMap: /** @type {Map<any, any>} */ (new Map()) }
      }),
    )

    /** @type {Array<{ trackIdx: number, track: any, diarized: any[], stats: Map<number, any>, idMap: Map<any, any> }>} */
    const preparedNear = []
    for (const [trackIdx, res] of nearSettled.entries()) {
      if (res.status === 'fulfilled' && res.value) {
        preparedNear.push(res.value)
      } else if (res.status === 'rejected') {
        log.warn(`[callId=${callId}] Error during diarization of ad-hoc near-track #${trackIdx}:`, res.reason?.message || res.reason)
      }
    }

    /** @type {any[]} */
    let farDiarized = []
    if (masterFarPath) {
      try {
        farDiarized = await diarizeWavFile(masterFarPath)
      } catch (err) {
        log.warn(`[callId=${callId}] Error during diarization of ad-hoc common mix:`, err?.message || err)
      }
    }

    if (farDiarized.length === 0 && preparedNear.length === 0) {
      throw new Error(`[callId=${callId}] There is no far mix with speech or successful near tracks — nothing to process`)
    }

    const farStats = groupSegmentsBySpeaker(farDiarized)
    stageTimingsMs.diarization = Date.now() - stageStart
    log.info(`[callId=${callId}] [2/5] Diarization of ad-hoc completed in ${(stageTimingsMs.diarization / 1000).toFixed(1)}s (near=${preparedNear.length}, farSegments=${farDiarized.length}, farSpeakers=${farStats.size}).`)

    // Stage [3/5]: Identify near-end speakers first, then match remaining bridge speakers against unattributed participants
    stageStart = Date.now()
    log.info(`[callId=${callId}] [3/5] Identification of ad-hoc conference participants...`)
    await updateProcessingStage(jobId, 'biometrics', stageTimingsMs)

    /** @type {Set<number>} */
    const knownNearEmployeeIds = new Set()

    for (const item of preparedNear) {
      const matchedParticipant = resolveNearOwnerParticipant(item.track, participants)
      const isSingleSpeaker = item.stats.size === 1
      const ownerCandidates = matchedParticipant && isSingleSpeaker ? [matchedParticipant] : participants
      const baseFallbackName = matchedParticipant?.display_name || item.track.ownerDisplayName || (item.track.ownerDn ? `line ${item.track.ownerDn}` : `Participant line ${item.trackIdx + 1}`)

      const idMap = await identifyAndEnrollCallSpeakers(item.stats, item.track.path, tempDir, ownerCandidates, {
        channelRole: null,
        allowEnrollment: false,
        fallbackLineLabel: isSingleSpeaker ? baseFallbackName : '',
      })

      for (const [rawSpk, identity] of idMap.entries()) {
        const strKey = `near_${item.trackIdx}_spk_${rawSpk}`
        const safeIdentity = identity?.fullName ? identity : { fullName: isSingleSpeaker ? baseFallbackName : `${baseFallbackName} (speaker ${Number(rawSpk) + 1})`, identificationSrc: 'unknown' }
        idMap.set(rawSpk, safeIdentity)
        mergedIdentityMap.set(strKey, safeIdentity)
        if (safeIdentity.employeeId) {
          knownNearEmployeeIds.add(Number(safeIdentity.employeeId))
        }
      }
      item.idMap = idMap
    }

    const remainingParticipants = participants.filter((p) => !p.employee_id || !knownNearEmployeeIds.has(Number(p.employee_id)))
    const farIdentityMap =
      farStats.size > 0
        ? await identifyAndEnrollCallSpeakers(farStats, masterFarPath, tempDir, remainingParticipants, {
            channelRole: null,
            allowEnrollment: false,
          })
        : new Map()

    for (const [rawSpk, identity] of farIdentityMap.entries()) {
      const strKey = `far_spk_${rawSpk}`
      const safeIdentity = identity?.fullName ? identity : { fullName: `Participant of the conference ${Number(rawSpk) + 1}`, identificationSrc: 'unknown' }
      farIdentityMap.set(rawSpk, safeIdentity)
      mergedIdentityMap.set(strKey, safeIdentity)
    }

    stageTimingsMs.biometrics = Date.now() - stageStart
    const recognizedNames = Array.from(mergedIdentityMap.values())
      .map((v) => v.fullName)
      .join(', ')
    log.info(`[callId=${callId}] [3/5] Identification of ad-hoc completed in ${(stageTimingsMs.biometrics / 1000).toFixed(1)}s (participants: ${recognizedNames || 'not determined'}).`)
        // Stage [4/5]: Transcribe near tracks and master bridge track via semaphore-throttled ASR, then deduplicate echo
    stageStart = Date.now()
    log.info(`[callId=${callId}] [4/5] Transcription of ad-hoc tracks (Whisper, limit=${WHISPER_CONCURRENCY})...`)
    await updateProcessingStage(jobId, 'asr', stageTimingsMs)

    const runWhisperSlot = createAsyncSemaphore(WHISPER_CONCURRENCY)
    /** @type {string[]} */
    const plainTextChunks = []
    let detectedLanguage = 'ru'
    let usedExternalGpu = false

    const nearAsrSettled = await Promise.allSettled(
      preparedNear.map((item) =>
        runWhisperSlot(async () => {
          const whisperRes = await transcribeWithBurstOffload(item.track.path, { language: 'ru', timeoutMs: WHISPER_TASK_TIMEOUT_MS, callId, durationSec: call.duration_sec, callType: call.call_type })
          return { item, whisperRes }
        }),
      ),
    )

    /** @type {any[]} */
    const nearSegmentsAll = []
    for (const [idx, res] of nearAsrSettled.entries()) {
      if (res.status === 'fulfilled') {
        const { item, whisperRes } = res.value
        if (whisperRes.language) detectedLanguage = whisperRes.language
        if (whisperRes.provider === 'external_gpu') usedExternalGpu = true
        if (whisperRes.text) plainTextChunks.push(whisperRes.text)
        const aligned = alignTranscriptWithSpeakers(whisperRes.segments, item.diarized, item.idMap).map((seg) => ({
          ...seg,
          spkIdx: `near_${item.trackIdx}_spk_${seg.spkIdx}`,
        }))
        nearSegmentsAll.push(...aligned)
      } else {
        log.error(`[callId=${callId}] Whisper ad-hoc near-track #${idx} failed:`, res.reason?.message || res.reason)
      }
    }

    /** @type {any[]} */
    let farAlignedUnique = []
    if (masterFarPath && farDiarized.length > 0) {
      try {
        const farWhisper = await runWhisperSlot(() => transcribeWithBurstOffload(masterFarPath, { language: 'ru', timeoutMs: WHISPER_TASK_TIMEOUT_MS, callId, durationSec: call.duration_sec, callType: call.call_type }))
        if (farWhisper.language) detectedLanguage = farWhisper.language
        if (farWhisper.provider === 'external_gpu') usedExternalGpu = true
        if (farWhisper.text) plainTextChunks.push(farWhisper.text)
        const farAlignedRaw = alignTranscriptWithSpeakers(farWhisper.segments, farDiarized, farIdentityMap).map((seg) => ({
          ...seg,
          spkIdx: `far_spk_${seg.spkIdx}`,
        }))
        farAlignedUnique = farAlignedRaw.filter((seg) => !isDuplicateOfNearSegments(seg, nearSegmentsAll))
      } catch (err) {
        log.error(`[callId=${callId}] Whisper ad-hoc common mix failed:`, err?.message || err)
      }
    }

    const enrichedSegments = [...nearSegmentsAll, ...farAlignedUnique].sort((a, b) => a.startSec - b.startSec).map((seg, idx) => ({ ...seg, segmentIndex: idx }))
    const fallbackPlainText = plainTextChunks.join('\n')

    stageTimingsMs.asr = Date.now() - stageStart
    stageTimingsMs.asr_provider = usedExternalGpu ? 'external_gpu' : 'local_whisper'
    log.info(`[callId=${callId}] [4/5] Whisper ad-hoc completed in ${(stageTimingsMs.asr / 1000).toFixed(1)}s (near=${nearSegmentsAll.length}, farUnique=${farAlignedUnique.length}, total segments=${enrichedSegments.length}).`)

    return { enrichedSegments, mergedIdentityMap, detectedLanguage, fallbackPlainText }
  } finally {
    await cleanupAdHocBundle(manifestPath, manifest)
  }
}
