// backend/modules/external-asr/externalAsrClient.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Client for an external GPU ASR service behind an NTLM-authenticated proxy.
 * Handles multipart WAV upload, polling for transcription completion, payload normalization,
 * and guaranteed remote task/audio cleanup in a `finally` block.
 */

import fs from 'node:fs/promises'
import { createLogger } from '../../core/logger.js'
import { curlNtlmRequest, getExternalAsrConfig } from './ntlmClient.js'

const log = createLogger('EXTERNAL-ASR-API')

const UPLOAD_TIMEOUT_MS = 180_000
const STATUS_GET_TIMEOUT_MS = 60_000
const RESULT_GET_TIMEOUT_MS = 120_000
const DELETE_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 3_000
const MAX_NET_RETRIES = 3

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Retries transient `curlNtlmRequest` failures up to `MAX_NET_RETRIES` times with a 3s backoff. */
async function curlWithRetry(cfg, requestOpts, { callId, label }) {
  let lastErr = null
  for (let attempt = 1; attempt <= MAX_NET_RETRIES; attempt += 1) {
    try {
      return await curlNtlmRequest(cfg, requestOpts)
    } catch (err) {
      lastErr = err
      if (attempt < MAX_NET_RETRIES) {
        log.warn(`[callId=${callId}] [${label}] Transient network/proxy error (attempt ${attempt}/${MAX_NET_RETRIES}): ${err.message} — retrying in 3s...`)
        await sleep(3_000)
      }
    }
  }
  throw lastErr
}

/** Normalizes heterogeneous ASR JSON responses (`segments`, `result.segments`, or `chunks`) and deduplicates identical lines. */
function normalizeRemoteSegments(payload) {
  const rawList = Array.isArray(payload) ? payload : Array.isArray(payload?.segments) ? payload.segments : Array.isArray(payload?.result?.segments) ? payload.result.segments : Array.isArray(payload?.chunks) ? payload.chunks : []

  /** @type {Array<{ startSec: number, endSec: number, text: string, avgLogprob: number|null }>} */
  const segments = []
  const seenKeys = new Set()
  for (const item of rawList) {
    const start = Number(item?.start ?? item?.startSec ?? item?.timestamp?.at(0) ?? 0)
    const end = Number(item?.end ?? item?.endSec ?? item?.timestamp?.at(1) ?? start)
    const text = String(item?.text ?? '').trim()
    if (!text) continue
    const startSec = Number.isFinite(start) ? Number(start.toFixed(2)) : 0
    const endSec = Number.isFinite(end) ? Number(end.toFixed(2)) : 0
    const dedupKey = `${startSec}|${endSec}|${text.toLowerCase()}`
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    segments.push({
      startSec,
      endSec,
      text,
      avgLogprob: typeof item?.avg_logprob === 'number' ? item.avg_logprob : null,
    })
  }

  const fullText = String(payload?.text ?? payload?.result?.text ?? '').trim() || segments.map((s) => s.text).join(' ')
  const language = String(payload?.language ?? payload?.result?.language ?? 'ru').trim() || 'ru'
  return { text: fullText, language, segments }
}

/** Deletes the remote transcription job and uploaded audio file on the external GPU server. */
async function deleteRemoteTask(cfg, taskId, callId) {
  if (!taskId) return
  try {
    const resp = await curlWithRetry(
      cfg,
      {
        method: 'DELETE',
        url: `${cfg.baseUrl}/api/transcriptions/${encodeURIComponent(taskId)}`,
        referer: `${cfg.baseUrl}/transcribe/${encodeURIComponent(taskId)}`,
        timeoutMs: DELETE_TIMEOUT_MS,
      },
      { callId, label: 'DELETE-TASK' },
    )
    if ((resp.statusCode >= 200 && resp.statusCode < 300) || resp.statusCode === 404) {
      log.info(`[callId=${callId}] Remote task & audio cleaned up: taskId=${taskId} (HTTP ${resp.statusCode})`)
    } else {
      log.warn(`[callId=${callId}] Remote cleanup returned HTTP ${resp.statusCode} for taskId=${taskId}`)
    }
  } catch (err) {
    log.warn(`[callId=${callId}] Remote cleanup failed for taskId=${taskId}: ${err.message}`)
  }
}

/**
 * Uploads a WAV file to the external GPU ASR service, polls until completion,
 * returns normalized transcript segments, and deletes the remote task afterward.
 *
 * @param {string} wavPath - Path to the 16kHz mono PCM WAV file on disk.
 * @param {Object} [options={}]
 * @param {string|number} [options.callId='N/A'] - Call ID included in structured log prefixes.
 * @param {string} [options.language='ru'] - Fallback language code if omitted by the remote response.
 * @param {number} [options.timeoutMs=0] - Minimum polling budget in ms (auto-scaled up to 25 min for long files).
 * @returns {Promise<{
 *   text: string,
 *   language: string,
 *   segments: Array<{ startSec: number, endSec: number, text: string, avgLogprob: number|null }>
 * }>}
 */
export async function transcribeWithExternalGpu(wavPath, { callId = 'N/A', language = 'ru', timeoutMs = 0 } = {}) {
  const cfg = getExternalAsrConfig()
  if (!cfg.configured) {
    throw new Error('External GPU ASR is not configured in .env')
  }

  await fs.access(wavPath)
  // Estimate audio duration from 16kHz 16-bit mono WAV byte size (32 KB/s) to scale polling deadline
  const effectiveDurationSec = await fs
    .stat(wavPath)
    .then((s) => s.size / 32000)
    .catch(() => 300)
  const maxPollWaitMs = Math.min(1_500_000, Math.max(600_000, Number(timeoutMs) || 0, Math.ceil(effectiveDurationSec * 600)))

  let taskId = null
  try {
    log.info(`[callId=${callId}] Uploading audio to external GPU ASR...`)
    const uploadUrl = `${cfg.baseUrl}/api/upload?model=${encodeURIComponent(cfg.model)}&batch_size=${encodeURIComponent(cfg.batchSize)}`
    const uploadResp = await curlWithRetry(
      cfg,
      {
        method: 'POST',
        url: uploadUrl,
        referer: `${cfg.baseUrl}/transcribe`,
        formFilePath: wavPath,
        timeoutMs: UPLOAD_TIMEOUT_MS,
      },
      { callId, label: 'UPLOAD' },
    )

    if (uploadResp.statusCode < 200 || uploadResp.statusCode >= 300) {
      throw new Error(`[UPLOAD] HTTP ${uploadResp.statusCode}: ${uploadResp.body.slice(0, 300)}`)
    }

    const uploadData = JSON.parse(uploadResp.body)
    taskId = uploadData?.id || uploadData?.task_id || uploadData?.taskId
    if (!taskId) {
      throw new Error(`[UPLOAD] Missing taskId in response: ${uploadResp.body.slice(0, 300)}`)
    }

    const taskReferer = `${cfg.baseUrl}/transcribe/${encodeURIComponent(taskId)}`
    const deadlineMs = Date.now() + maxPollWaitMs

    while (Date.now() < deadlineMs) {
      await sleep(POLL_INTERVAL_MS)
      const statusResp = await curlWithRetry(
        cfg,
        {
          method: 'GET',
          url: `${cfg.baseUrl}/api/transcriptions/${encodeURIComponent(taskId)}/status`,
          referer: taskReferer,
          timeoutMs: STATUS_GET_TIMEOUT_MS,
        },
        { callId, label: 'POLL-STATUS' },
      )

      if (statusResp.statusCode < 200 || statusResp.statusCode >= 300) {
        throw new Error(`[POLL] HTTP ${statusResp.statusCode}: ${statusResp.body.slice(0, 300)}`)
      }

      const state = JSON.parse(statusResp.body)
      const status = String(state?.status || '').toLowerCase()

      if (status === 'completed' || status === 'done' || status === 'success') {
        if (state?.segments || state?.result || state?.text) {
          return normalizeRemoteSegments(state)
        }
        const resultResp = await curlWithRetry(
          cfg,
          {
            method: 'GET',
            url: `${cfg.baseUrl}/api/transcriptions/${encodeURIComponent(taskId)}`,
            referer: taskReferer,
            timeoutMs: RESULT_GET_TIMEOUT_MS,
          },
          { callId, label: 'FETCH-RESULT' },
        )
        if (resultResp.statusCode < 200 || resultResp.statusCode >= 300) {
          throw new Error(`[RESULT] HTTP ${resultResp.statusCode}: ${resultResp.body.slice(0, 300)}`)
        }
        return normalizeRemoteSegments(JSON.parse(resultResp.body))
      }

      if (status === 'failed' || status === 'error') {
        throw new Error(`[REMOTE-FAILED] ${state?.error || state?.message || statusResp.body.slice(0, 300)}`)
      }
    }

    throw new Error(`[POLL-TIMEOUT] External GPU ASR exceeded ${Math.round(maxPollWaitMs / 1000)}s for taskId=${taskId}`)
  } finally {
    await deleteRemoteTask(cfg, taskId, callId)
  }
}
