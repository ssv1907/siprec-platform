// backend/modules/biometrics/biometricsCore.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Core voice biometrics engine: speaker identification by cosine similarity
 * with quality-adjusted dynamic thresholds, and transactional Rolling Enrollment orchestration
 * with anti-spoofing / cross-domain / foreign-escalation guards.
 */

import { logAudit } from '../../core/audit.js'
import { withTransaction } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { l2Normalize } from './voiceEmbeddingExtractor.js'
import { findTopVoiceprints, upsertEmployeeVoiceprintInTx } from './voiceprintsQueries.js'

const log = createLogger('BIOMETRICS')

/** Calibration version tag stored alongside voiceprints and audit logs. */
export const THRESHOLDS_VERSION = 'v2.0-8k-g711'

/** Baseline similarity and call quality thresholds for 8kHz G.711 telephony audio. */
export const IDENTIFY_THRESHOLDS = Object.freeze({
  matchMinSim: 0.9,
  ownerOverrideMinSim: 0.93,
  minCallQuality: 0.75,
})

export const DEFAULT_MATCH_SIMILARITY_THRESHOLD = IDENTIFY_THRESHOLDS.matchMinSim
export const OVERRIDE_CUCM_OWNER_SIMILARITY_THRESHOLD = IDENTIFY_THRESHOLDS.ownerOverrideMinSim

const AMBIGUOUS_MARGIN_THRESHOLD = 0.05
const TARGET_CLEAN_SPEECH_SEC = 120
const TARGET_MIN_CALLS = 2
const TOP_CANDIDATES_LIMIT = 5

/**
 * Adjusts `baseThreshold` upward when `callQuality` falls below `0.9` to prevent false positives on noisy calls.
 * Returns `null` if `callQuality` is below `IDENTIFY_THRESHOLDS.minCallQuality` (`0.75`).
 *
 * @param {number} baseThreshold - Minimum similarity required at full quality (`>= 0.9`).
 * @param {number} [callQuality=1] - Normalized call audio quality score (`0..1`).
 * @returns {number|null} Effective similarity threshold, or `null` if audio quality is too low.
 */
export function computeEffectiveMatchThreshold(baseThreshold, callQuality) {
  const quality = Number(callQuality ?? 1)
  if (IDENTIFY_THRESHOLDS.minCallQuality > quality) {
    return null
  }
  const penalty = 0.9 > quality ? 1 + (0.9 - quality) : 1
  return Number((baseThreshold * penalty).toFixed(4))
}

/**
 * Matches an extracted voice embedding against stored employee voiceprints in the same `(sampleRate, codec)` domain.
 * Enforces both the quality-adjusted similarity threshold and a minimum margin (`minMargin`) between the top-1
 * and top-2 candidates to avoid ambiguous attributions.
 *
 * @param {number[]} embeddingArray - L2-normalized speaker embedding vector.
 * @param {Object} [options={}]
 * @param {number} [options.callQuality=1] - Audio quality score (`0..1`).
 * @param {number} [options.sampleRate=8000] - Audio sample rate in Hz.
 * @param {string} [options.codec='g711'] - Audio codec domain identifier.
 * @param {number} [options.minSimilarity=0.9] - Base cosine similarity threshold.
 * @param {number} [options.minMargin=0.05] - Minimum required similarity gap between top-1 and top-2 candidates.
 * @param {boolean} [options.includeEnrolling=false] - Whether to search incomplete (shadow-enrolling) voiceprints.
 * @returns {Promise<{
 *   match: Object|null,
 *   ambiguousCandidates: Object[],
 *   bestCandidate: Object|null,
 *   effectiveThreshold: number|null,
 *   thresholdsVersion: string,
 *   rejectedReason: 'empty_embedding'|'low_call_quality'|'below_threshold'|'ambiguous_margin'|null
 * }>}
 */
export async function identifySpeakerByEmbedding(embeddingArray, options = {}) {
  const callQuality = Number(options.callQuality ?? 1)
  const sampleRate = Number(options.sampleRate) || 8000
  const codec = String(options.codec || 'g711')
    .trim()
    .toLowerCase()

  if (!Array.isArray(embeddingArray) || embeddingArray.length === 0) {
    return {
      match: null,
      ambiguousCandidates: [],
      bestCandidate: null,
      effectiveThreshold: null,
      thresholdsVersion: THRESHOLDS_VERSION,
      rejectedReason: 'empty_embedding',
    }
  }

  const baseSimilarity = Number(options.minSimilarity ?? IDENTIFY_THRESHOLDS.matchMinSim)
  const effectiveThreshold = computeEffectiveMatchThreshold(baseSimilarity, callQuality)

  if (effectiveThreshold === null) {
    return {
      match: null,
      ambiguousCandidates: [],
      bestCandidate: null,
      effectiveThreshold: null,
      thresholdsVersion: THRESHOLDS_VERSION,
      rejectedReason: 'low_call_quality',
    }
  }

  const minMargin = Number(options.minMargin ?? AMBIGUOUS_MARGIN_THRESHOLD)
  const rows = await findTopVoiceprints(embeddingArray, TOP_CANDIDATES_LIMIT, {
    sampleRate,
    codec,
    includeEnrolling: Boolean(options.includeEnrolling),
  })

  const mapped = rows.map((r) => ({
    employeeId: r.employee_id,
    fullName: r.full_name,
    cucmUserId: r.cucm_userid,
    isFormerEmployee: !r.is_active,
    isShadowEnroll: Boolean(r.is_shadow_enroll),
    qualityScore: Number(r.quality_score || 0),
    voiceprintThresholdsVersion: r.thresholds_version || null,
    sampleRate: Number(r.sample_rate || 8000),
    codec: r.codec || 'g711',
    similarity: Number(Number(r.similarity).toFixed(4)),
  }))
  const bestCandidate = mapped.at(0) || null

  const aboveThreshold = mapped.filter((r) => r.similarity >= effectiveThreshold)
  if (aboveThreshold.length === 0) {
    return {
      match: null,
      ambiguousCandidates: [],
      bestCandidate,
      effectiveThreshold,
      thresholdsVersion: THRESHOLDS_VERSION,
      rejectedReason: 'below_threshold',
    }
  }

  const top1 = aboveThreshold.at(0)
  const top2 = aboveThreshold.at(1)

  if (top2 && minMargin > top1.similarity - top2.similarity) {
    return {
      match: null,
      ambiguousCandidates: aboveThreshold,
      bestCandidate,
      effectiveThreshold,
      thresholdsVersion: THRESHOLDS_VERSION,
      rejectedReason: 'ambiguous_margin',
    }
  }

  return {
    match: top1,
    ambiguousCandidates: [],
    bestCandidate,
    effectiveThreshold,
    thresholdsVersion: THRESHOLDS_VERSION,
    rejectedReason: null,
  }
}

/**
 * Incrementally updates an employee's centroid voiceprint with a new speech sample (>= 6.0s).
 * Runs inside a transaction and logs an audit event once target speech duration (120s) and call count (2)
 * are reached, marking the employee eligible for deferred CUCM recording disablement at 23:00.
 *
 * @param {string|number} employeeId - Target employee ID.
 * @param {number[]} newEmbedding - L2-normalized embedding from the current call.
 * @param {number} speechDurationSec - Clean speech duration in seconds (minimum `6.0`).
 * @param {Object} [meta={}]
 * @param {number} [meta.intraConsistency=0.85] - Within-call embedding consistency score (`0..1`).
 * @param {number} [meta.sampleRate=8000] - Audio sample rate in Hz.
 * @param {string} [meta.codec='g711'] - Audio codec domain identifier.
 * @returns {Promise<{
 *   updated: boolean,
 *   completed: boolean,
 *   reason?: string,
 *   details?: Object,
 *   qualityScore?: number,
 *   avgIntraSimilarity?: number,
 *   thresholdsVersion?: string
 * }>}
 */
export async function updateRollingEnrollment(employeeId, newEmbedding, speechDurationSec, meta = {}) {
  if (!employeeId || !Array.isArray(newEmbedding) || 6.0 > Number(speechDurationSec || 0)) {
    return { updated: false, completed: false, reason: 'invalid_input' }
  }
  /** @type {any} */
  const outcome = await withTransaction(async (client) => {
    const progress = await upsertEmployeeVoiceprintInTx(client, {
      employeeId,
      newEmbedding,
      speechDurationSec,
      intraConsistency: Number(meta.intraConsistency ?? 0.85),
      sampleRate: Number(meta.sampleRate) || 8000,
      codec: meta.codec || 'g711',
      thresholdsVersion: THRESHOLDS_VERSION,
      normalizeFn: l2Normalize,
      targetSpeechSec: TARGET_CLEAN_SPEECH_SEC,
      targetMinCalls: TARGET_MIN_CALLS,
    })

    if (!progress || progress.status !== 'updated') {
      return progress || { status: 'skipped' }
    }

    if (progress.isComplete) {
      await logAudit(
        {
          action: 'rolling_enrollment.completed',
          targetType: 'employee',
          targetId: employeeId,
          details: {
            cucmUserId: progress.emp.cucm_userid,
            fullName: progress.emp.full_name,
            enrolledCallsCnt: progress.nextCallsCnt,
            cleanSpeechSec: progress.nextSpeechSec,
            qualityScore: progress.qualityScore,
            avgIntraSimilarity: progress.avgIntraSimilarity,
            thresholdsVersion: THRESHOLDS_VERSION,
            deferredCucmDisableUntil: '23:00',
          },
        },
        client,
      )
    }

    return progress
  })

  if (outcome.status === 'rejected_foreign_escalation') {
    const d = outcome.details
    log.warn(
      `Enrollment escalation rejected for employeeId=${employeeId} (${THRESHOLDS_VERSION}): foreignEmployeeId=${d.foreignEmployeeId} (${d.foreignFullName}), foreignSimilarity=${d.foreignSimilarity}, cleanDurationSec=${d.cleanDurationSec} (required >=${d.requiredSpeechSec}), intraConsistency=${d.intraConsistency} (required >=${d.requiredConsistency})`,
    )
    return { updated: false, completed: false, reason: outcome.status, details: d }
  }

  if (outcome.status === 'rejected_self_mismatch') {
    const d = outcome.details
    log.warn(`Enrollment rejected (protection against voice spoofing) for employeeId=${employeeId} (${THRESHOLDS_VERSION}): selfSimilarity=${d.selfSimilarity} < ${d.minSelfRequired}, samples=${d.existingSamplesCount}, cleanDurationSec=${d.cleanDurationSec}, intraConsistency=${d.intraConsistency}`)
    return { updated: false, completed: false, reason: outcome.status, details: d }
  }

  if (outcome.status === 'rejected_cross_domain') {
    const d = outcome.details
    log.warn(`Enrollment rejected (cross-domain prohibited) for employeeId=${employeeId}: existing=${d.existingDomain}, incoming=${d.incomingDomain}`)
    return { updated: false, completed: false, reason: outcome.status, details: d }
  }

  if (outcome.status !== 'updated') {
    return { updated: false, completed: false, reason: outcome.status || 'skipped' }
  }

  if (outcome.isComplete) {
    log.info(`Rolling Enrollment completed for employeeId=${employeeId} (quality=${outcome.qualityScore}%, intra=${outcome.avgIntraSimilarity}, version=${THRESHOLDS_VERSION}). Disabling recording in CUCM scheduled for 23:00.`)
  }

  return {
    updated: true,
    completed: Boolean(outcome.isComplete),
    qualityScore: outcome.qualityScore,
    avgIntraSimilarity: outcome.avgIntraSimilarity,
    thresholdsVersion: THRESHOLDS_VERSION,
  }
}
