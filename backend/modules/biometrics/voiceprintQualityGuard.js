// backend/modules/biometrics/voiceprintQualityGuard.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Pure quality scoring and anti-spoofing / domain-consistency guards
 * for Rolling Enrollment voiceprint updates.
 */

import { cosineSimilarity } from './voiceEmbeddingExtractor.js'

/** Minimum cosine similarity required against a single-sample initial voiceprint. */
export const SELF_SIMILARITY_FIRST_SAMPLE_MIN = 0.8
/** Minimum cosine similarity required against an established multi-sample voiceprint. */
export const SELF_SIMILARITY_MULTI_SAMPLE_MIN = 0.76
/** Similarity threshold above which an incoming sample resembles another enrolled employee. */
export const FOREIGN_ESCALATION_SIMILARITY = 0.74
/** Minimum clean speech duration (seconds) required to accept a sample that resembles a foreign voiceprint. */
export const FOREIGN_ESCALATION_MIN_SPEECH_SEC = 10.0
/** Minimum intra-call consistency required to accept a sample that resembles a foreign voiceprint. */
export const FOREIGN_ESCALATION_MIN_CONSISTENCY = 0.8

/**
 * Computes a composite 1..100 voiceprint quality score from speech duration (max 40 pts),
 * session count (max 25 pts), and average intra-speaker consistency (max 35 pts).
 *
 * @param {Object} metrics
 * @param {number} metrics.totalSpeechSec - Accumulated clean speech duration in seconds.
 * @param {number} metrics.samplesCount - Number of enrolled call sessions.
 * @param {number} metrics.avgIntraSimilarity - Running average consistency score (`0..1`).
 * @returns {number} Clamped quality score (`1..100`, 2 decimal places).
 */
export function computeVoiceprintQualityScore({ totalSpeechSec, samplesCount, avgIntraSimilarity }) {
  const speechPoints = Math.min(40, (Number(totalSpeechSec || 0) / 120) * 40)
  const sessionsPoints = Math.min(25, (Number(samplesCount || 0) / 3) * 25)
  const clampedSim = Math.max(0.7, Math.min(0.95, Number(avgIntraSimilarity || 0.8)))
  const consistencyPoints = ((clampedSim - 0.7) / 0.25) * 35
  const rawTotal = speechPoints + sessionsPoints + consistencyPoints
  return Number(Math.max(1, Math.min(100, rawTotal)).toFixed(2))
}

/**
 * Evaluates whether an enrollment sample that closely matches another employee (`foreignCandidate`)
 * meets stricter speech duration and consistency thresholds before proceeding.
 *
 * @param {Object} params
 * @param {{ employee_id: number|string, full_name: string, similarity: number }|null} params.foreignCandidate
 * @param {number} params.speechDurationSec
 * @param {number} params.intraConsistency
 * @param {string} params.thresholdsVersion
 * @returns {{ allowed: boolean, details?: Object }}
 */
export function evaluateForeignEscalation({ foreignCandidate, speechDurationSec, intraConsistency, thresholdsVersion }) {
  if (!foreignCandidate) {
    return { allowed: true }
  }
  const foreignSim = Number(Number(foreignCandidate.similarity).toFixed(4))
  const meetsEscalation = Number(speechDurationSec) >= FOREIGN_ESCALATION_MIN_SPEECH_SEC && Number(intraConsistency) >= FOREIGN_ESCALATION_MIN_CONSISTENCY

  if (meetsEscalation) {
    return { allowed: true }
  }

  return {
    allowed: false,
    details: {
      foreignEmployeeId: foreignCandidate.employee_id,
      foreignFullName: foreignCandidate.full_name,
      foreignSimilarity: foreignSim,
      cleanDurationSec: Number(speechDurationSec),
      intraConsistency: Number(intraConsistency),
      requiredSpeechSec: FOREIGN_ESCALATION_MIN_SPEECH_SEC,
      requiredConsistency: FOREIGN_ESCALATION_MIN_CONSISTENCY,
      thresholdsVersion,
    },
  }
}

/**
 * Validates acoustic domain compatibility and self-similarity against an existing voiceprint,
 * then blends the incoming embedding using duration- and consistency-weighted averaging.
 *
 * @param {Object} params
 * @param {Object|null} params.existingRow - Existing `voiceprints` DB row (or `null` for first enrollment sample).
 * @param {number[]} params.normalizedNew - Incoming L2-normalized embedding vector.
 * @param {number} params.speechDurationSec - Clean speech duration of the incoming sample in seconds.
 * @param {number} params.intraConsistency - Within-call consistency of the incoming sample (`0..1`).
 * @param {number} params.normalizedSampleRate - Target domain sample rate in Hz.
 * @param {string} params.normalizedCodec - Target domain codec identifier (lowercase).
 * @param {string} params.thresholdsVersion - Active calibration version tag.
 * @param {(vec: number[]) => number[]} params.normalizeFn - L2 normalization function.
 * @param {string|number} params.employeeId - Target employee ID (used in dimensionality mismatch errors).
 * @returns {{
 *   ok: boolean,
 *   status?: 'rejected_cross_domain'|'rejected_self_mismatch',
 *   details?: Object,
 *   blendedVector?: number[],
 *   nextSamplesCount?: number,
 *   nextTotalVoiceSec?: number,
 *   nextAvgIntraSim?: number,
 *   selfSimilarity?: number|null
 * }}
 */
export function blendAndValidateVoiceprint({ existingRow, normalizedNew, speechDurationSec, intraConsistency, normalizedSampleRate, normalizedCodec, thresholdsVersion, normalizeFn, employeeId }) {
  if (!existingRow) {
    return {
      ok: true,
      blendedVector: normalizedNew,
      nextSamplesCount: 1,
      nextTotalVoiceSec: Number(Number(speechDurationSec).toFixed(2)),
      nextAvgIntraSim: Number(Number(intraConsistency).toFixed(4)),
      selfSimilarity: null,
    }
  }

  // Prevent mixing embeddings extracted from incompatible sample rates or codecs
  if (Number(existingRow.sample_rate) !== normalizedSampleRate || String(existingRow.codec || '').toLowerCase() !== normalizedCodec) {
    return {
      ok: false,
      status: 'rejected_cross_domain',
      details: {
        existingDomain: `${existingRow.sample_rate}/${existingRow.codec}`,
        incomingDomain: `${normalizedSampleRate}/${normalizedCodec}`,
        thresholdsVersion,
      },
    }
  }

  const oldArr = JSON.parse(existingRow.vec_text)
  if (oldArr.length !== normalizedNew.length) {
    throw new Error(`The dimensionality of the imprint employeeId=${employeeId} does not match the new one (${oldArr.length} vs ${normalizedNew.length}) — retraining is required`)
  }

  const existingCount = Number(existingRow.samples_count || 1)
  const selfSimilarity = Number(cosineSimilarity(oldArr, normalizedNew).toFixed(4))
  const minSelfRequired = existingCount === 1 ? SELF_SIMILARITY_FIRST_SAMPLE_MIN : SELF_SIMILARITY_MULTI_SAMPLE_MIN

  // Reject samples that diverge too far from the employee's existing voiceprint (anti-spoofing / wrong speaker on line)
  if (minSelfRequired > selfSimilarity) {
    return {
      ok: false,
      status: 'rejected_self_mismatch',
      details: {
        selfSimilarity,
        minSelfRequired,
        existingSamplesCount: existingCount,
        cleanDurationSec: Number(speechDurationSec),
        intraConsistency: Number(intraConsistency),
        thresholdsVersion,
      },
    }
  }

  // Weight incoming sample by its clean speech duration scaled by acoustic consistency
  const prevSpeechSec = Math.max(1, Number(existingRow.total_speech_sec || 0))
  const incomingWeight = Math.max(1, Number(speechDurationSec) * Math.max(0.5, Number(intraConsistency)))
  const merged = oldArr.map((v, idx) => (v * prevSpeechSec + (normalizedNew.at(idx) ?? 0) * incomingWeight) / (prevSpeechSec + incomingWeight))
  const blendedVector = normalizeFn(merged)

  const nextSamplesCount = existingCount + 1
  const nextTotalVoiceSec = Number((Number(existingRow.total_speech_sec || 0) + Number(speechDurationSec)).toFixed(2))
  const prevAvgSim = Number(existingRow.avg_intra_similarity || intraConsistency)
  const combinedSampleSim = (Number(intraConsistency) + selfSimilarity) / 2
  const nextAvgIntraSim = Number(((prevAvgSim * existingCount + combinedSampleSim) / nextSamplesCount).toFixed(4))

  return {
    ok: true,
    blendedVector,
    nextSamplesCount,
    nextTotalVoiceSec,
    nextAvgIntraSim,
    selfSimilarity,
  }
}
