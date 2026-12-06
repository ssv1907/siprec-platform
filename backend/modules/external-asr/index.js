// backend/modules/external-asr/index.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Hybrid ASR router supporting burst-offload to an external GPU ASR service
 * with automatic fallback to the local `whisper.cpp` server on errors or when rules do not match.
 */

import { createLogger } from '../../core/logger.js'
import { transcribeAudioFile } from '../../integrations/whisper-client.js'
import { getAiRuntimeSettings } from '../settings/settingsService.js'
import { countPendingProcessingJobs } from '../worker/queueQueries.js'
import { transcribeWithExternalGpu } from './externalAsrClient.js'
import { getExternalAsrConfig } from './ntlmClient.js'

const log = createLogger('EXTERNAL-ASR')

export { getExternalAsrConfig }

/**
 * Transcribes a WAV audio file using either the external GPU ASR cluster or local Whisper,
 * based on runtime routing mode (`'off'`, `'always'`, or `'rules'` matching call type, minimum
 * duration, and pending worker queue depth). Seamlessly falls back to local Whisper on any external failure.
 *
 * @param {string} wavFilePath - Path to the 16kHz mono PCM WAV file on disk.
 * @param {Object} [options={}]
 * @param {string} [options.language='ru'] - ISO-639-1 language hint.
 * @param {number} [options.timeoutMs] - Optional transcription timeout override in milliseconds.
 * @param {string|number|null} [options.callId=null] - Call ID used for structured logging.
 * @param {number} [options.durationSec=0] - Call audio duration in seconds (evaluated against `externalAsrMinDurationSec`).
 * @param {string|null} [options.callType=null] - Call type (`'1on1'`, `'adhoc'`, or `'conference'`).
 * @returns {Promise<{
 *   text: string,
 *   language: string,
 *   segments: Array<{ startSec: number, endSec: number, text: string, avgLogprob: number|null }>,
 *   provider: 'external_gpu'|'local_whisper'
 * }>}
 */
export async function transcribeWithBurstOffload(wavFilePath, { language = 'ru', timeoutMs = undefined, callId = null, durationSec = 0, callType = null } = {}) {
  const safeDuration = Number(durationSec) || 0
  const normalizedCallType = callType ? String(callType).trim() : null

  try {
    const settings = await getAiRuntimeSettings()
    const cfg = getExternalAsrConfig()
    const mode = settings.externalAsrMode || (settings.externalAsrEnabled ? 'rules' : 'off')

    if (mode !== 'off' && cfg.configured) {
      let shouldRouteExternal = false
      let reason = ''

      if (mode === 'always') {
        shouldRouteExternal = true
        reason = 'mode=always'
      } else if (mode === 'rules') {
        const allowedTypes = Array.isArray(settings.externalAsrCallTypes) ? settings.externalAsrCallTypes : ['1on1', 'adhoc', 'conference']
        const typeOk = !normalizedCallType || allowedTypes.includes(normalizedCallType)
        const minDur = Number(settings.externalAsrMinDurationSec) || 0
        const durationOk = safeDuration >= minDur

        if (typeOk && durationOk) {
          const queueThreshold = Number(settings.externalAsrQueueThreshold) || 0
          if (queueThreshold <= 0) {
            shouldRouteExternal = true
            reason = `type=${normalizedCallType || 'any'}, duration=${Math.round(safeDuration)}s >= ${minDur}s, queueThreshold=0`
          } else {
            // Offload to external GPU only when the local worker queue exceeds the burst threshold
            const queueDepth = await countPendingProcessingJobs()
            if (queueDepth >= queueThreshold) {
              shouldRouteExternal = true
              reason = `type=${normalizedCallType || 'any'}, duration=${Math.round(safeDuration)}s >= ${minDur}s, queue=${queueDepth} >= ${queueThreshold}`
            }
          }
        }
      }

      if (shouldRouteExternal) {
        log.info(`[callId=${callId ?? '?'}] Routing to external GPU ASR (${reason})`)
        const externalRes = await transcribeWithExternalGpu(wavFilePath, { language, timeoutMs, callId })
        return { ...externalRes, provider: 'external_gpu' }
      }
    }
  } catch (externalErr) {
    log.warn(`[callId=${callId ?? '?'}] External GPU ASR failed (${externalErr?.message || externalErr}), falling back to local Whisper`)
  }

  const localRes = await transcribeAudioFile(wavFilePath, { language, timeoutMs })
  return { ...localRes, provider: 'local_whisper' }
}
