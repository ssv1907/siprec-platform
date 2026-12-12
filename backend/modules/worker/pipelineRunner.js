// backend/modules/worker/pipelineRunner.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Top-level AI worker job orchestrator (`[1/5]` audio prep -> `[2-4/5]` diarization/biometrics/ASR
 * pipeline dispatch -> `[5/5]` LLM summarization & protocol extraction -> PostgreSQL persistence & temp cleanup).
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from '../../core/config.js'
import { createLogger } from '../../core/logger.js'
import { summarizeCallTranscript } from '../../integrations/llama/client.js'
import { getAiRuntimeSettings } from '../settings/settingsService.js'
import { runAdHocPipeline } from './adHocPipeline.js'
import { normalizeToMono16k, splitStereoChannels } from './audioProcessor.js'
import { inspectAudioFile } from './mediaExec.js'
import { runMonoPipeline } from './monoPipeline.js'
import { runOneOnOnePipeline } from './oneOnOnePipeline.js'
import { updateProcessingStage } from './queueQueries.js'
import { completeShortCallJob, saveCompletedCallAnalysis } from './workerResultsQueries.js'

const log = createLogger('AI-PIPELINE')

/** Returns file size in bytes, or `null` if the file cannot be statted. */
async function getSafeFileSize(filePath) {
  try {
    const stat = await fs.stat(filePath)
    return stat.size
  } catch {
    return null
  }
}

/** @type {any} */
const EMPTY_PROTOCOL = { topics: [], agreements: [], actionItems: [], sentiment: null }

/**
 * Executes the full 5-stage AI processing pipeline for a claimed worker job:
 * 1. Inspects the working WAV and skips AI stages if duration is `< 1.0s`.
 * 2. Splits stereo channels (`1on1`) or normalizes mono audio (`adhoc` / `conference`).
 * 3. Dispatches to `runAdHocPipeline`, `runOneOnOnePipeline`, or `runMonoPipeline`.
 * 4. Generates an LLM call summary and structured protocol (non-fatal if Llama is unavailable).
 * 5. Persists transcript segments, resolved participant identities, and stage timings, then removes `tempDir`.
 *
 * @param {Object} jobContext - Claimed job bundle from `queueQueries`.
 * @param {string|number} jobContext.jobId - `processing_jobs.id`.
 * @param {Object} jobContext.call - Call record (`id`, `call_type`, `work_wav_path`, `caller_dn`, `callee_dn`, `cms_space_uri`, `cms_call_id`).
 * @param {Object[]} jobContext.participants - Initial `call_participants` rows from DB.
 * @returns {Promise<void>}
 */
export async function processSingleJob(jobContext) {
  const startedMs = Date.now()
  const { jobId, call, participants } = jobContext
  const callId = call.id
  const rawWavPath = call.work_wav_path

  if (!rawWavPath) {
    throw new Error(`Call with ID ${callId} is missing the path to the working WAV file (work_wav_path IS NULL).`)
  }

  log.info(`Processing call ${callId}, job ${jobId}, type ${call.call_type} (${path.basename(rawWavPath)})`)
  const tempDir = path.join(config.storage.workAudioDir, `job_${callId}`)
  await fs.mkdir(tempDir, { recursive: true })
  /** @type {Record<string, any>} */
  const stageTimingsMs = {}

  try {
    const meta = await inspectAudioFile(rawWavPath)
    const audioSizeBytes = await getSafeFileSize(rawWavPath)

    if (!Number.isFinite(meta.durationSec) || meta.durationSec <= 0) {
      throw new Error(`Call ${callId}: Invalid audio duration (${meta.durationSec}) — file corrupted?`)
    }

    if (1.0 > meta.durationSec) {
      log.warn(`Call ${callId} is too short (${meta.durationSec}s), skipping AI processing.`)
      await completeShortCallJob({ jobId, callId, durationSec: meta.durationSec, audioSizeBytes, stageTimingsMs })
      return
    }

    const isAdHoc = call.call_type === 'adhoc'
    const isDualChannel = !isAdHoc && meta.channels >= 2
    const leftPath = path.join(tempDir, 'ch0_left.wav')
    const rightPath = path.join(tempDir, 'ch1_right.wav')
    const mono16kPath = path.join(tempDir, 'mono16k.wav')

    // Stage [1/5]: Prepare 16kHz PCM WAV tracks matching the call topology
    await updateProcessingStage(jobId, 'audio_prep', stageTimingsMs)
    log.info(`[callId=${callId}] [1/5] Audio preparation (${isAdHoc ? 'Ad-Hoc conference' : isDualChannel ? '2-channel 1-on-1' : '1 mono-channel'}, ${meta.durationSec.toFixed(1)}s)...`)
    if (isDualChannel) {
      await splitStereoChannels(rawWavPath, leftPath, rightPath)
    } else {
      await normalizeToMono16k(rawWavPath, mono16kPath)
    }

    // Stages [2/5]..[4/5]: Run topology-specific diarization, biometrics, and ASR pipeline
    let pipelineResult
    if (isAdHoc) {
      pipelineResult = await runAdHocPipeline({ jobId, call, participants, mono16kPath, tempDir, stageTimingsMs })
    } else if (isDualChannel) {
      pipelineResult = await runOneOnOnePipeline({ jobId, call, participants, leftPath, rightPath, tempDir, stageTimingsMs })
    } else {
      pipelineResult = await runMonoPipeline({ jobId, call, participants, mono16kPath, tempDir, stageTimingsMs })
    }

    const { enrichedSegments, mergedIdentityMap, detectedLanguage, fallbackPlainText } = pipelineResult
    const formattedDialog = enrichedSegments.length > 0 ? enrichedSegments.map((s) => `[${s.speakerLabel}]: ${s.text}`).join('\n') : fallbackPlainText

    // Stage [5/5]: Generate LLM summary & protocol (best-effort; call still completes if LLM is offline)
    let llmSummary = null
    if (formattedDialog && formattedDialog.trim().length > 0) {
      const stageStartLlm = Date.now()
      log.info(`[callId=${callId}] [5/5] Generating summary and protocol (LLM, ${formattedDialog.length} characters)...`)
      await updateProcessingStage(jobId, 'llm_summary', stageTimingsMs)
      const contextHint = call.call_type === 'adhoc' ? 'Ad-Hoc telephone conference CUCM / Cisco Meeting Server' : call.call_type === 'conference' ? `Video conference "${call.cms_space_uri || call.cms_call_id || 'Untitled'}" ` : `1-on-1 phone call ${call.caller_dn || '?'} -> ${call.callee_dn || '?'}`

      const aiSettings = await getAiRuntimeSettings()
      const targetLang = aiSettings.translationEnabled ? aiSettings.translationTargetLang || 'ru' : detectedLanguage || 'ru'

      try {
        llmSummary = await summarizeCallTranscript(formattedDialog, { contextHint, targetLang })
      } catch (llmErr) {
        log.warn(`[callId=${callId}] LLM summary unavailable, saving result without protocol:`, llmErr?.message || llmErr)
      }
      stageTimingsMs.llm_summary = Date.now() - stageStartLlm
    } else {
      log.warn(`[callId=${callId}] Transcript is empty — LLM not invoked.`)
    }
    stageTimingsMs.total = Date.now() - startedMs

    await saveCompletedCallAnalysis({
      jobId,
      callId,
      durationSec: meta.durationSec,
      audioSizeBytes,
      stageTimingsMs,
      detectedLanguage,
      summaryMarkdown: llmSummary?.summary || 'Summary not generated: LLM service unavailable or speech not detected.',
      protocolJson: llmSummary
        ? {
            topics: llmSummary.topics,
            agreements: llmSummary.agreements,
            actionItems: llmSummary.actionItems,
            sentiment: llmSummary.sentiment,
          }
        : EMPTY_PROTOCOL,
      speakerIdentities: mergedIdentityMap,
      segments: enrichedSegments,
    })

    const elapsedSec = ((Date.now() - startedMs) / 1000).toFixed(2)
    log.info(`Processing call ${callId} completed in ${elapsedSec}s ( ${enrichedSegments.length} segments${llmSummary ? '' : ', without LLM summary'}).`)
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}
