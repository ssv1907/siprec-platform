// backend/integrations/sherpaWorker.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Worker-thread execution engine for `sherpa-onnx-node`.
 * Runs CPU-bound offline speaker diarization (Pyannote segmentation + speaker embedding clustering),
 * Silero VAD speech segmentation for isolated stereo channels, and voiceprint extraction off the main event loop.
 * Splits audio longer than `MAX_SINGLE_CHUNK_SEC` (5 min) into chunks and stitches speaker IDs across chunk boundaries.
 */

import fs from 'node:fs'
import { parentPort } from 'node:worker_threads'
import sherpa from 'sherpa-onnx-node'
import { config } from '../core/config.js'
import { computeEmbeddingFromWaveWithMetrics } from '../modules/biometrics/voiceEmbeddingExtractor.js'

/** File URL passed to `new Worker(SHERPA_WORKER_URL)` from the main thread. */
export const SHERPA_WORKER_URL = new URL(import.meta.url)

const SHERPA_THREADS = Number(config.ai?.sherpaThreads) || 8
const MAX_SINGLE_CHUNK_SEC = 300
const SPEAKER_MERGE_COSINE_MIN = 0.72
const MIN_EMBED_SEC = 6.0
const VAD_WINDOW_SIZE = 512
const VAD_BUFFER_SECONDS = 60

// Tiny FIFO cache (2 entries) so consecutive diarize/vad + embed calls on the same WAV avoid re-reading disk
const waveCache = new Map()
const WAVE_CACHE_MAX = 2

let diarizationInstance = null
let embeddingExtractorInstance = null
let vadInstance = null

function ensureModelsExist() {
  if (!fs.existsSync(config.ai.sherpaSegmentationModel)) {
    throw new Error(`Sherpa segmentation model not found: ${config.ai.sherpaSegmentationModel}`)
  }
  if (!fs.existsSync(config.ai.sherpaEmbeddingModel)) {
    throw new Error(`Sherpa embedding model not found: ${config.ai.sherpaEmbeddingModel}`)
  }
}

function ensureVadModelExists() {
  if (!config.ai?.sherpaVadModel || !fs.existsSync(config.ai.sherpaVadModel)) {
    throw new Error(`Sherpa VAD model not found: ${config.ai?.sherpaVadModel || 'not configured'}`)
  }
}

function readWaveCached(wavPath) {
  const hit = waveCache.get(wavPath)
  if (hit) return hit
  const wave = sherpa.readWave(wavPath)
  if (wave && wave.samples && wave.samples.length > 0) {
    if (waveCache.size >= WAVE_CACHE_MAX) {
      waveCache.delete(waveCache.keys().next().value)
    }
    waveCache.set(wavPath, wave)
  }
  return wave
}

function getDiarizer() {
  if (diarizationInstance) return diarizationInstance
  ensureModelsExist()

  diarizationInstance = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: config.ai.sherpaSegmentationModel }, numThreads: SHERPA_THREADS, debug: 0 },
    embedding: { model: config.ai.sherpaEmbeddingModel, numThreads: SHERPA_THREADS, debug: 0 },
    clustering: { numClusters: -1, threshold: 0.78 },
    minDurationOn: 0.7,
    minDurationOff: 0.6,
  })
  return diarizationInstance
}

function getWorkerEmbeddingExtractor() {
  if (embeddingExtractorInstance) return embeddingExtractorInstance
  ensureModelsExist()

  embeddingExtractorInstance = new sherpa.SpeakerEmbeddingExtractor({
    model: config.ai.sherpaEmbeddingModel,
    numThreads: SHERPA_THREADS,
    debug: 0,
  })
  return embeddingExtractorInstance
}

function getVadDetector() {
  if (vadInstance) return vadInstance
  ensureVadModelExists()

  vadInstance = new sherpa.Vad(
    {
      sileroVad: {
        model: config.ai.sherpaVadModel,
        threshold: 0.5,
        minSilenceDuration: 0.6,
        minSpeechDuration: 0.7,
        windowSize: VAD_WINDOW_SIZE,
      },
      sampleRate: 16000,
      numThreads: 1,
      debug: 0,
    },
    VAD_BUFFER_SECONDS,
  )
  return vadInstance
}

function l2NormalizeVec(vec) {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const val = vec.at(i) ?? 0
    sumSq += val * val
  }
  const norm = Math.sqrt(sumSq)
  if (!norm || !Number.isFinite(norm)) return null
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = (vec.at(i) ?? 0) / norm
  }
  return out
}

function cosineSim(a, b) {
  if (!a || !b || a.length !== b.length) return -1
  let dot = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += (a.at(i) ?? 0) * (b.at(i) ?? 0)
  }
  return dot
}

/** Computes an L2-normalized centroid voiceprint from up to 25s of a speaker's segments (>= 0.8s each). */
function computeLocalSpeakerEmbedding(samples, sampleRate, speakerSegments) {
  const extractor = getWorkerEmbeddingExtractor()
  const stream = extractor.createStream()
  let acceptedSamples = 0

  for (const seg of speakerSegments) {
    const startIdx = Math.max(0, Math.floor(seg.startSec * sampleRate))
    const endIdx = Math.min(samples.length, Math.floor(seg.endSec * sampleRate))
    if (endIdx - startIdx >= Math.floor(sampleRate * 0.8)) {
      stream.acceptWaveform({ samples: samples.subarray(startIdx, endIdx), sampleRate })
      acceptedSamples += endIdx - startIdx
      if (acceptedSamples >= sampleRate * 25) break
    }
  }
  stream.inputFinished()

  if (acceptedSamples < Math.floor(sampleRate * 1.5) || !extractor.isReady(stream)) {
    return null
  }
  return l2NormalizeVec(extractor.compute(stream))
}

/** Normalizes `sherpa-onnx-node` segment tuples/objects and verifies speaker IDs were not collapsed. */
function parseRawSegments(rawSegments, wavPath, offsetSec = 0) {
  const raw = rawSegments || []

  const parsed = raw.map((seg) => {
    const isArray = Array.isArray(seg)
    const start = Number((isArray ? seg.at(0) : seg?.start) ?? 0) + offsetSec
    const end = Number((isArray ? seg.at(1) : seg?.end) ?? 0) + offsetSec
    const speaker = Number((isArray ? seg.at(2) : seg?.speaker) ?? 0)

    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(speaker)) {
      throw new Error(`[SHERPA-WORKER] ${wavPath}: Unparsable diarization segment (${JSON.stringify(seg)})`)
    }
    return {
      speaker,
      startSec: Number(start.toFixed(2)),
      endSec: Number(end.toFixed(2)),
      durationSec: Number(Math.max(0, end - start).toFixed(2)),
    }
  })

  const rawSpeakerCount = new Set(raw.map((seg) => (Array.isArray(seg) ? seg.at(2) : seg?.speaker))).size
  const parsedSpeakerCount = new Set(parsed.map((p) => p.speaker)).size
  if (raw.length > 0 && rawSpeakerCount > 1 && parsedSpeakerCount === 1) {
    throw new Error(`[SHERPA-WORKER] ${wavPath}: Raw diarization distinguishes ${rawSpeakerCount} speakers, but parsed result shows only one`)
  }
  return parsed
}
/**
 * Diarizes recordings longer than `MAX_SINGLE_CHUNK_SEC` in 5-minute windows to bound memory usage,
 * matching local chunk speakers to global speaker IDs via cosine similarity (>= `SPEAKER_MERGE_COSINE_MIN`).
 */
function diarizeLongWaveInChunks(wave, wavPath) {
  const sampleRate = wave.sampleRate || 16000
  const chunkSamplesLen = MAX_SINGLE_CHUNK_SEC * sampleRate
  const diarizer = getDiarizer()

  /** @type {Array<{ id: number, embedding: Float32Array|null }>} */
  const globalSpeakers = []
  /** @type {Array<{ speaker: number, startSec: number, endSec: number, durationSec: number }>} */
  const mergedSegments = []

  for (let startIdx = 0; startIdx < wave.samples.length; startIdx += chunkSamplesLen) {
    const endIdx = Math.min(wave.samples.length, startIdx + chunkSamplesLen)
    const chunkSamples = wave.samples.subarray(startIdx, endIdx)
    if (chunkSamples.length < sampleRate) continue

    const offsetSec = startIdx / sampleRate
    const raw = diarizer.process(chunkSamples)
    const localSegments = parseRawSegments(raw, wavPath, 0)

    /** @type {Map<number, typeof localSegments>} */
    const byLocalSpeaker = new Map()
    for (const seg of localSegments) {
      if (!byLocalSpeaker.has(seg.speaker)) byLocalSpeaker.set(seg.speaker, [])
      byLocalSpeaker.get(seg.speaker)?.push(seg)
    }

    const localToGlobalId = new Map()
    for (const [localId, segs] of byLocalSpeaker.entries()) {
      const emb = computeLocalSpeakerEmbedding(chunkSamples, sampleRate, segs)
      let bestGlobal = null
      let bestSim = -1

      if (emb) {
        for (const gs of globalSpeakers) {
          if (!gs.embedding) continue
          const sim = cosineSim(emb, gs.embedding)
          if (sim > bestSim) {
            bestSim = sim
            bestGlobal = gs
          }
        }
      }

      if (bestGlobal && bestSim >= SPEAKER_MERGE_COSINE_MIN) {
        localToGlobalId.set(localId, bestGlobal.id)
      } else {
        const newId = globalSpeakers.length
        globalSpeakers.push({ id: newId, embedding: emb })
        localToGlobalId.set(localId, newId)
      }
    }

    for (const seg of localSegments) {
      mergedSegments.push({
        speaker: localToGlobalId.get(seg.speaker) ?? seg.speaker,
        startSec: Number((seg.startSec + offsetSec).toFixed(2)),
        endSec: Number((seg.endSec + offsetSec).toFixed(2)),
        durationSec: seg.durationSec,
      })
    }
  }

  return mergedSegments
}

/**
 * Runs Silero VAD on a 16kHz mono PCM wave and returns speech intervals with `speaker: 0`.
 * Resets detector state before and after each file to prevent cross-call leakage.
 */
function detectVoiceActivityTask(wave) {
  if (!wave || !wave.samples || wave.samples.length === 0) {
    return []
  }

  const sampleRate = wave.sampleRate || 16000
  const vad = getVadDetector()
  vad.reset()

  /** @type {Array<{ speaker: number, startSec: number, endSec: number, durationSec: number }>} */
  const segments = []

  const drainVadQueue = () => {
    while (!vad.isEmpty()) {
      const seg = vad.front()
      vad.pop()
      const startSamples = Number(seg?.start ?? 0)
      const segSamplesLen = Number(seg?.samples?.length ?? 0)
      if (segSamplesLen <= 0) continue

      const startSec = startSamples / sampleRate
      const endSec = (startSamples + segSamplesLen) / sampleRate
      segments.push({
        speaker: 0,
        startSec: Number(startSec.toFixed(2)),
        endSec: Number(endSec.toFixed(2)),
        durationSec: Number(Math.max(0, endSec - startSec).toFixed(2)),
      })
    }
  }

  try {
    for (let offset = 0; offset < wave.samples.length; offset += VAD_WINDOW_SIZE) {
      const end = Math.min(wave.samples.length, offset + VAD_WINDOW_SIZE)
      vad.acceptWaveform(wave.samples.subarray(offset, end))
      drainVadQueue()
    }
    vad.flush()
    drainVadQueue()
  } finally {
    vad.reset()
  }

  return segments
}

/** Extracts an L2-normalized embedding from a continuous `[startSec, endSec]` slice (requires >= `MIN_EMBED_SEC`). */
function computeEmbeddingTask(wave, { startSec = 0, endSec = null } = {}) {
  if (!wave || !wave.samples || wave.samples.length === 0) {
    return null
  }

  const sampleRate = wave.sampleRate || 16000
  const startIdx = Math.max(0, Math.floor(startSec * sampleRate))
  const endIdx = endSec !== null ? Math.min(wave.samples.length, Math.floor(endSec * sampleRate)) : wave.samples.length

  const slice = wave.samples.subarray(startIdx, endIdx)
  if (Math.floor(sampleRate * MIN_EMBED_SEC) > slice.length) {
    return null
  }

  const extractor = getWorkerEmbeddingExtractor()
  const stream = extractor.createStream()
  stream.acceptWaveform({ samples: slice, sampleRate })
  stream.inputFinished()

  if (!extractor.isReady(stream)) {
    return null
  }
  return l2NormalizeVec(extractor.compute(stream))
}

function computeEmbeddingWithMetricsTask(wave, segments, options = {}) {
  const extractor = getWorkerEmbeddingExtractor()
  return computeEmbeddingFromWaveWithMetrics(wave, segments, extractor, options)
}

// Main worker message loop handling 'diarize', 'vad', 'embed', and 'embedWithMetrics' tasks
if (parentPort) {
  parentPort.on('message', (msg) => {
    const { taskId, type, wavPath, startSec, endSec, segments, options } = msg || {}
    try {
      if (type === 'vad') {
        const wave = readWaveCached(wavPath)
        const vadSegments = detectVoiceActivityTask(wave)
        parentPort.postMessage({ taskId, ok: true, segments: vadSegments })
        return
      }

      if (type === 'embed' || type === 'embedWithMetrics') {
        const wave = readWaveCached(wavPath)
        const result = type === 'embed' ? computeEmbeddingTask(wave, { startSec, endSec }) : computeEmbeddingWithMetricsTask(wave, segments, options)
        parentPort.postMessage({ taskId, ok: true, result })
        return
      }

      const wave = readWaveCached(wavPath)
      if (!wave || !wave.samples || wave.samples.length === 0) {
        parentPort.postMessage({ taskId, ok: true, segments: [] })
        return
      }
      const sampleRate = wave.sampleRate || 16000
      const totalDurationSec = wave.samples.length / sampleRate

      const diarizedSegments = totalDurationSec > MAX_SINGLE_CHUNK_SEC ? diarizeLongWaveInChunks(wave, wavPath) : parseRawSegments(getDiarizer().process(wave.samples), wavPath, 0)

      parentPort.postMessage({ taskId, ok: true, segments: diarizedSegments })
    } catch (err) {
      parentPort.postMessage({ taskId, ok: false, error: err?.message || String(err) })
    }
  })
}
