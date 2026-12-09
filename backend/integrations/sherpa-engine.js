// backend/integrations/sherpa-engine.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Main-thread controller for Sherpa-ONNX speaker diarization, VAD segmentation, and voice embedding extraction.
 * Manages a singleton `worker_threads` instance (`sherpaWorker.js`) with a serialized FIFO task queue,
 * dynamic file-size-based timeouts, and automatic worker respawn on crashes or hangs.
 */

import fs from 'node:fs'
import { Worker } from 'node:worker_threads'
import { createLogger } from '../core/logger.js'
import { SHERPA_WORKER_URL } from './sherpaWorker.js'
import { cosineSimilarity, l2Norm, l2Normalize } from '../modules/biometrics/voiceEmbeddingExtractor.js'

export { cosineSimilarity, l2Norm, l2Normalize }

/** @type {Worker|null} */
let diarizerWorker = null
let nextTaskId = 1
/** @type {Map<number, { resolve: (value: any) => void, reject: (reason?: any) => void, timer: NodeJS.Timeout }>} */
const pendingTasks = new Map()
/** @type {Promise<unknown>} */
let workerQueueTail = Promise.resolve()

const log = createLogger('SHERPA')
const DEFAULT_DIARIZE_TIMEOUT_MS = Number(process.env.SHERPA_DIARIZE_TIMEOUT_MS) || 600_000
const DEFAULT_VAD_TIMEOUT_MS = Number(process.env.SHERPA_VAD_TIMEOUT_MS) || 120_000
const DEFAULT_EMBED_TIMEOUT_MS = Number(process.env.SHERPA_EMBED_TIMEOUT_MS) || 120_000

/** Fails all in-flight worker tasks and clears their timeout timers after a worker crash/exit. */
function rejectAllPending(reasonErr) {
  for (const [taskId, entry] of pendingTasks.entries()) {
    clearTimeout(entry.timer)
    pendingTasks.delete(taskId)
    entry.reject(reasonErr)
  }
}

/** Lazily spawns or returns the active Sherpa worker thread and wires lifecycle listeners. */
function getDiarizerWorker() {
  if (diarizerWorker) return diarizerWorker

  const worker = new Worker(SHERPA_WORKER_URL)

  worker.on('message', (msg) => {
    const entry = pendingTasks.get(msg?.taskId)
    if (!entry) return
    clearTimeout(entry.timer)
    pendingTasks.delete(msg.taskId)
    if (msg.ok) {
      entry.resolve(msg)
    } else {
      entry.reject(new Error(msg.error || 'Error in sherpaWorker'))
    }
  })

  worker.on('error', (err) => {
    const normalizedErr = err instanceof Error ? err : new Error(String(err))
    log.error('Error in Sherpa diarization worker:', normalizedErr.message)

    worker.terminate().catch(() => {})
    diarizerWorker = null
    rejectAllPending(normalizedErr)
  })

  worker.on('exit', (code) => {
    if (diarizerWorker === worker) {
      diarizerWorker = null
    }
    if (code !== 0) {
      rejectAllPending(new Error(`Sherpa diarization worker exited with code ${code}`))
    }
  })

  diarizerWorker = worker
  return worker
}

async function terminateAndResetWorker() {
  const current = diarizerWorker
  diarizerWorker = null
  if (current) {
    await current.terminate().catch(() => {})
  }
}

/** Estimates required processing timeout from 16kHz 16-bit mono PCM WAV byte size (32 KB/s), clamped to 20 min. */
function resolveDynamicTimeoutMs(wavPath, baseTimeoutMs) {
  try {
    const stat = fs.statSync(wavPath)
    const approxSec = stat.size / 32000
    const dynamicMs = Math.ceil(approxSec * 400) + 120_000
    return Math.min(1_200_000, Math.max(baseTimeoutMs, dynamicMs))
  } catch {
    return baseTimeoutMs
  }
}

/** Dispatches a single task to the worker thread and arms a watchdog timer that restarts the worker on hang. */
function postTask(taskId, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const worker = getDiarizerWorker()

    const timer = setTimeout(async () => {
      pendingTasks.delete(taskId)
      log.error(`Sherpa worker task timeout (${timeoutMs}ms) — forced sherpaWorker restart`)
      await terminateAndResetWorker()
      reject(new Error(`Sherpa worker task timeout (${timeoutMs}ms)`))
    }, timeoutMs)

    pendingTasks.set(taskId, { resolve, reject, timer })
    worker.postMessage({ taskId, ...payload })
  })
}

/**
 * Runs speaker diarization on a 16kHz mono PCM WAV file.
 *
 * @param {string} wavPath - Path to the input WAV file.
 * @param {Object} [options={}]
 * @param {number} [options.timeoutMs=600_000] - Minimum timeout in milliseconds (scaled up automatically for long files).
 * @returns {Promise<Array<{ speaker: number, startSec: number, endSec: number, durationSec?: number }>>}
 */
export function diarizeWavFile(wavPath, { timeoutMs = DEFAULT_DIARIZE_TIMEOUT_MS } = {}) {
  const run = () => postTask(nextTaskId++, { type: 'diarize', wavPath }, resolveDynamicTimeoutMs(wavPath, timeoutMs))
  const scheduled = workerQueueTail.then(run, run)
  workerQueueTail = scheduled.catch(() => {})
  return scheduled.then((msg) => msg.segments || [])
}

/**
 * Runs Silero VAD speech segmentation on an isolated single-party 16kHz mono PCM WAV file.
 *
 * @param {string} wavPath - Path to the input WAV file.
 * @param {Object} [options={}]
 * @param {number} [options.timeoutMs=120_000] - Minimum timeout in milliseconds.
 * @returns {Promise<Array<{ speaker: number, startSec: number, endSec: number, durationSec?: number }>>}
 */
export function detectSpeechSegmentsWavFile(wavPath, { timeoutMs = DEFAULT_VAD_TIMEOUT_MS } = {}) {
  const run = () => postTask(nextTaskId++, { type: 'vad', wavPath }, resolveDynamicTimeoutMs(wavPath, timeoutMs))
  const scheduled = workerQueueTail.then(run, run)
  workerQueueTail = scheduled.catch(() => {})
  return scheduled.then((msg) => msg.segments || [])
}

/**
 * Extracts a normalized speaker voice embedding vector from a continuous time range in a WAV file.
 *
 * @param {string} wavPath - Path to the input WAV file.
 * @param {Object} [options={}]
 * @param {number} [options.startSec=0] - Clip start offset in seconds.
 * @param {number|null} [options.endSec=null] - Clip end offset in seconds (`null` reads until EOF).
 * @param {number} [options.timeoutMs=120_000] - Minimum timeout in milliseconds.
 * @returns {Promise<number[]|null>} L2-normalized embedding vector, or `null` if speech is insufficient.
 */
export function extractVoiceEmbedding(wavPath, { startSec = 0, endSec = null, timeoutMs = DEFAULT_EMBED_TIMEOUT_MS } = {}) {
  const run = () => postTask(nextTaskId++, { type: 'embed', wavPath, startSec, endSec }, resolveDynamicTimeoutMs(wavPath, timeoutMs))
  const scheduled = workerQueueTail.then(run, run)
  workerQueueTail = scheduled.catch(() => {})
  return scheduled.then((msg) => msg.result ?? null)
}

/**
 * Extracts a speaker voice embedding across selected diarization segments along with speech duration and quality metrics.
 *
 * @param {string} wavPath - Path to the input WAV file.
 * @param {Array<{ startSec: number, endSec: number, speaker?: number|string }>} segments - Target speech intervals in seconds.
 * @param {Object} [options={}] - Extraction options (e.g., `{ mode: 'enrollment' | 'search' }`).
 * @returns {Promise<any>}
 */
export function extractVoiceEmbeddingWithMetrics(wavPath, segments, options = {}) {
  const run = () => postTask(nextTaskId++, { type: 'embedWithMetrics', wavPath, segments, options }, resolveDynamicTimeoutMs(wavPath, DEFAULT_EMBED_TIMEOUT_MS))
  const scheduled = workerQueueTail.then(run, run)
  workerQueueTail = scheduled.catch(() => {})
  return scheduled.then((msg) => msg.result ?? null)
}

/**
 * Convenience wrapper over `extractVoiceEmbeddingWithMetrics` in `'search'` mode returning only the embedding vector.
 *
 * @param {string} wavPath - Path to the input WAV file.
 * @param {Array<{ startSec: number, endSec: number, speaker?: number|string }>} segments - Target speech intervals in seconds.
 * @param {Object} [options={}] - Additional extraction options.
 * @returns {Promise<number[]|null>}
 */
export function extractVoiceEmbeddingFromSegments(wavPath, segments, options = {}) {
  return extractVoiceEmbeddingWithMetrics(wavPath, segments, { mode: 'search', ...options }).then((result) => result?.embedding ?? null)
}

