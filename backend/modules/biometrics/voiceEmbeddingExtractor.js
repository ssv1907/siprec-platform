// backend/modules/biometrics/voiceEmbeddingExtractor.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Pure vector math and multi-window acoustic embedding extraction pipeline.
 * Splits speaker segments into trimmed sub-windows, gates out silence via RMS energy,
 * filters outlier windows against the centroid, and computes a duration-weighted L2-normalized embedding.
 */

const EPS = 1e-12

/**
 * Computes the Euclidean (L2) norm of a numeric vector.
 *
 * @param {number[]|Float32Array} vec
 * @returns {number}
 */
export function l2Norm(vec) {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const val = vec.at(i)
    sumSq += val * val
  }
  return Math.sqrt(sumSq)
}

/**
 * Computes cosine similarity (`-1..1`) between two equal-length vectors.
 * Returns `0` if either vector is empty, mismatched in length, or near-zero norm.
 *
 * @param {number[]|Float32Array} a
 * @param {number[]|Float32Array} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0
  const na = l2Norm(a)
  const nb = l2Norm(b)
  if (EPS > na || EPS > nb) return 0
  let dot = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a.at(i) * b.at(i)
  }
  return dot / (na * nb)
}

/**
 * Normalizes a vector to unit L2 length and rounds each component to 6 decimal places.
 *
 * @param {number[]|Float32Array} vec
 * @returns {number[]}
 */
export function l2Normalize(vec) {
  const arr = Array.isArray(vec) ? vec : Array.from(vec)
  const norm = l2Norm(arr) || 1
  return arr.map((val) => Number((val / norm).toFixed(6)))
}

/** Element-wise sum of a non-empty list of equal-length vectors. */
function meanVector(list) {
  const first = list.at(0)
  const out = new Array(first.length).fill(0)
  for (const vec of list) {
    for (let i = 0; i < out.length; i += 1) {
      out[i] += vec.at(i)
    }
  }
  return out
}

/** Computes root-mean-square (RMS) amplitude of normalized PCM samples (`-1..1`). */
function rmsOfSamples(samples) {
  if (!samples || samples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples.at(i)
    sumSq += v * v
  }
  return Math.sqrt(sumSq / samples.length)
}

/**
 * Extracts a duration-weighted speaker voiceprint from diarized speech segments along with quality metrics.
 *
 * Pipeline steps:
 * 1. Sorts segments longest-first, trims `edgeTrimSec` from boundaries to avoid crosstalk, and slices into `windowSec` chunks up to `maxSpeechSec`.
 * 2. Discards low-energy windows below `rmsGate`.
 * 3. Extracts per-window embeddings via the Sherpa `extractor` and drops outliers deviating from the centroid (`< windowMinSim`).
 * 4. Averages remaining unit vectors weighted by duration and computes `intraConsistency`.
 *
 * @param {{ samples: Float32Array, sampleRate?: number }} wave - Decoded PCM audio buffer.
 * @param {Array<{ startSec: number, endSec: number }>} segments - Target speech intervals in seconds.
 * @param {Object} extractor - Sherpa-ONNX `SpeakerEmbeddingExtractor` instance.
 * @param {Object} [opts={}] - Tuning overrides (`mode`, `windowSec`, `maxSpeechSec`, `rmsGate`, `windowMinSim`, `domainSampleRate`, `domainCodec`).
 * @returns {{
 *   embedding: number[]|null,
 *   intraConsistency: number,
 *   windowsUsed: number,
 *   cleanDurationSec: number,
 *   sampleRate: number,
 *   codec: string
 * }}
 */
export function computeEmbeddingFromWaveWithMetrics(wave, segments, extractor, opts = {}) {
  const cfg = {
    mode: 'enrollment',
    edgeTrimSec: 0.15,
    windowSec: 5.0,
    minWindowSec: 2.5,
    maxSpeechSec: 45.0,
    rmsGate: 0.008,
    windowMinSim: 0.72,
    minWindowsForFilter: 3,
    domainSampleRate: 8000,
    domainCodec: 'g711',
    ...opts,
  }

  const emptyResult = {
    embedding: null,
    intraConsistency: 0,
    windowsUsed: 0,
    cleanDurationSec: 0,
    sampleRate: cfg.domainSampleRate,
    codec: cfg.domainCodec,
  }

  if (!wave || !wave.samples || wave.samples.length === 0 || !Array.isArray(segments) || segments.length === 0) {
    return emptyResult
  }

  const waveSampleRate = wave.sampleRate || 16000
  const minSegSec = cfg.mode === 'enrollment' ? 2.5 : 2.0

  // Process longest, cleanest segments first up to the maxSpeechSec budget
  const sortedSegments = segments.filter((s) => Number.isFinite(Number(s?.startSec)) && Number.isFinite(Number(s?.endSec)) && Number(s.endSec) - Number(s.startSec) >= minSegSec).sort((a, b) => Number(b.endSec) - Number(b.startSec) - (Number(a.endSec) - Number(a.startSec)))

  /** @type {Array<{ samples: Float32Array, durSec: number }>} */
  const windows = []
  let collectedSec = 0

  for (const seg of sortedSegments) {
    if (collectedSec >= cfg.maxSpeechSec) break
    const segStart = Number(seg.startSec) + cfg.edgeTrimSec
    const segEnd = Number(seg.endSec) - cfg.edgeTrimSec
    if (cfg.minWindowSec > segEnd - segStart) continue

    let pos = segStart
    while (segEnd - EPS > pos && cfg.maxSpeechSec > collectedSec) {
      const remain = Math.min(segEnd - pos, cfg.maxSpeechSec - collectedSec)
      let take = Math.min(cfg.windowSec, remain)
      // Absorb short trailing remainder into the current window rather than dropping it
      if (cfg.minWindowSec > remain - take) {
        take = remain
      }

      const i0 = Math.max(0, Math.round(pos * waveSampleRate))
      const i1 = Math.min(Math.round((pos + take) * waveSampleRate), wave.samples.length)
      const actualSamples = i1 - i0
      if (Math.round(cfg.minWindowSec * waveSampleRate) > actualSamples) {
        break
      }

      const durSec = actualSamples / waveSampleRate
      windows.push({ samples: wave.samples.subarray(i0, i1), durSec })
      pos += take
      collectedSec += durSec
    }
  }

  const loudWindows = windows.filter((w) => rmsOfSamples(w.samples) >= cfg.rmsGate)
  if (loudWindows.length === 0) {
    return emptyResult
  }

  /** @type {Array<{ vec: number[], durSec: number }>} */
  const embeddings = []
  for (const w of loudWindows) {
    const stream = extractor.createStream()
    stream.acceptWaveform({ samples: w.samples, sampleRate: waveSampleRate })
    stream.inputFinished()
    if (!extractor.isReady(stream)) continue
    const rawVec = Array.from(extractor.compute(stream))
    if (l2Norm(rawVec) > EPS) {
      embeddings.push({ vec: rawVec, durSec: w.durSec })
    }
  }

  if (embeddings.length > 0) {
    let kept = embeddings
    // Reject outlier windows (e.g., coughs, background talk) when >= minWindowsForFilter samples exist
    if (embeddings.length >= cfg.minWindowsForFilter) {
      const centroid = meanVector(embeddings.map((x) => x.vec))
      const cNorm = l2Norm(centroid)
      if (cNorm > EPS) {
        const unitCentroid = centroid.map((val) => val / cNorm)
        const keptRaw = embeddings.filter((x) => cosineSimilarity(x.vec, unitCentroid) >= cfg.windowMinSim)
        if (keptRaw.length > 0) {
          kept = keptRaw
        }
      }
    }

    const firstKept = kept.at(0)
    const acc = new Array(firstKept.vec.length).fill(0)
    let totalWeight = 0

    for (const item of kept) {
      const norm = l2Norm(item.vec)
      if (EPS > norm) continue
      const weight = item.durSec
      for (let i = 0; i < acc.length; i += 1) {
        acc[i] += (item.vec.at(i) / norm) * weight
      }
      totalWeight += weight
    }

    if (EPS > totalWeight) {
      return emptyResult
    }

    const normalizedEmbedding = l2Normalize(acc)
    let simSum = 0
    for (const item of kept) {
      simSum += cosineSimilarity(item.vec, normalizedEmbedding)
    }

    return {
      embedding: normalizedEmbedding,
      intraConsistency: Number((simSum / kept.length).toFixed(4)),
      windowsUsed: kept.length,
      cleanDurationSec: Number(kept.reduce((sum, item) => sum + item.durSec, 0).toFixed(2)),
      sampleRate: cfg.domainSampleRate,
      codec: cfg.domainCodec,
    }
  } else {
    return emptyResult
  }
}
