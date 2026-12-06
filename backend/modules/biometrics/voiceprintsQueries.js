// backend/modules/biometrics/voiceprintsQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview `pgvector` similarity queries and transactional Rolling Enrollment persistence
 * for employee voiceprints (`voiceprints` and `employees` tables).
 */

import pgvector from 'pgvector/pg'
import { query } from '../../core/db.js'
import { blendAndValidateVoiceprint, computeVoiceprintQualityScore, evaluateForeignEscalation, FOREIGN_ESCALATION_SIMILARITY } from './voiceprintQualityGuard.js'

/**
 * Queries the top-N closest voiceprints in the same `(sampleRate, codec)` domain
 * using `pgvector` cosine distance (`<=>`).
 *
 * @param {number[]} embeddingArray - Query L2-normalized embedding vector.
 * @param {number} [limit=5] - Maximum number of candidates to return.
 * @param {Object} [options={}]
 * @param {number} [options.sampleRate=8000] - Audio sample rate filter in Hz.
 * @param {string} [options.codec='g711'] - Audio codec filter.
 * @param {boolean} [options.includeEnrolling=false] - Whether to include incomplete draft voiceprints.
 * @returns {Promise<Object[]>}
 */
export async function findTopVoiceprints(embeddingArray, limit = 5, options = {}) {
  const vecSql = pgvector.toSql(embeddingArray)
  const sampleRate = Number(options.sampleRate) || 8000
  const codec = String(options.codec || 'g711')
    .trim()
    .toLowerCase()

  const statusFilter = options.includeEnrolling ? `AND e.enrollment_status IN ('enrolled', 'enrolling')` : `AND e.enrollment_status = 'enrolled' AND vp.is_draft = FALSE AND vp.quality_score > 0`

  const res = await query(
    `
    SELECT
      vp.employee_id,
      e.full_name,
      e.cucm_userid,
      e.is_active,
      e.enrollment_status,
      e.is_shadow_enroll,
      vp.is_draft,
      vp.quality_score,
      vp.avg_intra_similarity,
      vp.sample_rate,
      vp.codec,
      vp.thresholds_version,
      (1 - (vp.embedding <=> $1::vector)) AS similarity
    FROM voiceprints vp
    JOIN employees e ON e.id = vp.employee_id
    WHERE vp.sample_rate = $3
      AND LOWER(vp.codec) = $4
      ${statusFilter}
    ORDER BY vp.embedding <=> $1::vector ASC
    LIMIT $2
    `,
    [vecSql, limit, sampleRate, codec],
  )
  return res.rows
}

/**
 * Finds the closest voiceprint belonging to a different employee (`employee_id <> employeeId`)
 * with cosine similarity `>= minSimilarity` inside an active transaction.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {string|number} employeeId - Employee ID to exclude from the search.
 * @param {number[]} normalizedVector - Incoming L2-normalized embedding vector.
 * @param {number} minSimilarity - Minimum similarity threshold (`0..1`).
 * @param {Object} [options={}]
 * @param {number} [options.sampleRate=8000]
 * @param {string} [options.codec='g711']
 * @param {boolean} [options.includeDrafts=false]
 * @returns {Promise<Object|null>}
 */
export async function findDuplicateVoiceprintInTx(client, employeeId, normalizedVector, minSimilarity, options = {}) {
  const vecSql = pgvector.toSql(normalizedVector)
  const sampleRate = Number(options.sampleRate) || 8000
  const codec = String(options.codec || 'g711')
    .trim()
    .toLowerCase()
  const includeDrafts = Boolean(options.includeDrafts)

  const draftCondition = includeDrafts ? '' : `AND e.enrollment_status = 'enrolled' AND vp.is_draft = FALSE AND vp.quality_score > 0`

  const dupRes = await client.query(
    `
    SELECT
      vp.employee_id,
      e.full_name,
      e.cucm_userid,
      e.is_active,
      e.enrollment_status,
      vp.is_draft,
      (1 - (vp.embedding <=> $1::vector)) AS similarity
    FROM voiceprints vp
    JOIN employees e ON e.id = vp.employee_id
    WHERE vp.employee_id <> $2
      AND vp.sample_rate = $4
      AND LOWER(vp.codec) = $5
      ${draftCondition}
      AND (1 - (vp.embedding <=> $1::vector)) >= $3
    ORDER BY vp.embedding <=> $1::vector ASC
    LIMIT 1
    `,
    [vecSql, employeeId, minSimilarity, sampleRate, codec],
  )
  return dupRes.rows.at(0) || null
}

/**
 * Deletes an incomplete draft voiceprint for an employee still in `'enrolling'` status.
 *
 * @param {string|number} employeeId
 * @returns {Promise<void>}
 */
export async function deleteDraftVoiceprintByEmployeeId(employeeId) {
  await query(
    `
    DELETE FROM voiceprints vp
    USING employees e
    WHERE vp.employee_id = $1
      AND e.id = vp.employee_id
      AND e.enrollment_status = 'enrolling'
      AND vp.is_draft = TRUE
    `,
    [employeeId],
  )
}

/**
 * Validates, blends, and upserts an employee's Rolling Enrollment voiceprint inside a locked transaction.
 * Transitions the employee from `'enrolling'` (`is_draft = TRUE`) to `'enrolled'` (`is_draft = FALSE`)
 * once `targetSpeechSec`, `targetMinCalls`, and `qualityScore >= 70` are all satisfied.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {Object} params
 * @param {string|number} params.employeeId - Target employee ID.
 * @param {number[]|Float32Array} params.newEmbedding - Incoming speaker embedding vector.
 * @param {number} params.speechDurationSec - Clean speech duration in seconds.
 * @param {number} [params.intraConsistency=0.85] - Within-call embedding consistency (`0..1`).
 * @param {number} [params.sampleRate=8000] - Audio sample rate in Hz.
 * @param {string} [params.codec='g711'] - Audio codec domain identifier.
 * @param {string} [params.thresholdsVersion='v2.0-8k-g711'] - Active calibration version tag.
 * @param {(vec: number[]) => number[]} params.normalizeFn - L2 normalization function.
 * @param {number} params.targetSpeechSec - Required cumulative clean speech seconds to complete enrollment.
 * @param {number} params.targetMinCalls - Required minimum call sessions to complete enrollment.
 * @returns {Promise<{
 *   status: 'updated'|'skipped_not_enrolling'|'rejected_foreign_escalation'|'rejected_cross_domain'|'rejected_self_mismatch',
 *   emp?: Object,
 *   details?: Object,
 *   blendedVector?: number[],
 *   nextCallsCnt?: number,
 *   nextSpeechSec?: number,
 *   qualityScore?: number,
 *   avgIntraSimilarity?: number,
 *   selfSimilarity?: number|null,
 *   isComplete?: boolean,
 *   thresholdsVersion?: string
 * }>}
 */
export async function upsertEmployeeVoiceprintInTx(client, { employeeId, newEmbedding, speechDurationSec, intraConsistency = 0.85, sampleRate = 8000, codec = 'g711', thresholdsVersion = 'v2.0-8k-g711', normalizeFn, targetSpeechSec, targetMinCalls }) {
  const empRes = await client.query(
    `
    SELECT id, full_name, cucm_userid, enrollment_status, is_shadow_enroll, enrolled_calls_cnt, clean_speech_sec
    FROM employees
    WHERE id = $1
    FOR UPDATE
    `,
    [employeeId],
  )

  const emp = empRes.rows.at(0)

  if (!emp || emp.enrollment_status !== 'enrolling') {
    return { status: 'skipped_not_enrolling' }
  }

  const normalizedNew = normalizeFn(Array.from(newEmbedding))
  const normalizedCodec = String(codec || 'g711')
    .trim()
    .toLowerCase()
  const normalizedSampleRate = Number(sampleRate) || 8000

  // Check if the incoming voice closely matches another employee before blending
  const foreignCandidate = await findDuplicateVoiceprintInTx(client, employeeId, normalizedNew, FOREIGN_ESCALATION_SIMILARITY, {
    sampleRate: normalizedSampleRate,
    codec: normalizedCodec,
    includeDrafts: true,
  })

  const escalation = evaluateForeignEscalation({
    foreignCandidate,
    speechDurationSec,
    intraConsistency,
    thresholdsVersion,
  })
  if (!escalation.allowed) {
    return { status: 'rejected_foreign_escalation', emp, details: escalation.details }
  }

  const existingEmbRes = await client.query(
    `
    SELECT embedding::text AS vec_text, samples_count, total_speech_sec, avg_intra_similarity, sample_rate, codec, is_draft
    FROM voiceprints
    WHERE employee_id = $1
    FOR UPDATE
    `,
    [employeeId],
  )

  const blend = blendAndValidateVoiceprint({
    existingRow: existingEmbRes.rows.at(0) || null,
    normalizedNew,
    speechDurationSec,
    intraConsistency,
    normalizedSampleRate,
    normalizedCodec,
    thresholdsVersion,
    normalizeFn,
    employeeId,
  })

  if (!blend.ok) {
    return { status: blend.status, emp, details: blend.details }
  }

  const nextCallsCnt = Number(emp.enrolled_calls_cnt || 0) + 1
  const nextSpeechSec = Number((Number(emp.clean_speech_sec || 0) + Number(speechDurationSec)).toFixed(2))
  const qualityScore = computeVoiceprintQualityScore({
    totalSpeechSec: blend.nextTotalVoiceSec,
    samplesCount: blend.nextSamplesCount,
    avgIntraSimilarity: blend.nextAvgIntraSim,
  })

  const isCompleteNow = nextSpeechSec >= targetSpeechSec && nextCallsCnt >= targetMinCalls && qualityScore >= 70
  const nextStatus = isCompleteNow ? 'enrolled' : 'enrolling'
  const nextIsDraft = !isCompleteNow
  const nextShadowFlag = isCompleteNow ? false : Boolean(emp.is_shadow_enroll)

  const vecSql = pgvector.toSql(blend.blendedVector)
  await client.query(
    `
    INSERT INTO voiceprints (
      employee_id, embedding, samples_count, total_speech_sec, is_draft,
      quality_score, avg_intra_similarity, sample_rate, codec, thresholds_version, last_updated_at
    )
    VALUES ($1, $2::vector, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
    ON CONFLICT (employee_id) DO UPDATE SET
      embedding            = EXCLUDED.embedding,
      samples_count        = EXCLUDED.samples_count,
      total_speech_sec     = EXCLUDED.total_speech_sec,
      is_draft             = EXCLUDED.is_draft,
      quality_score        = EXCLUDED.quality_score,
      avg_intra_similarity = EXCLUDED.avg_intra_similarity,
      sample_rate          = EXCLUDED.sample_rate,
      codec                = EXCLUDED.codec,
      thresholds_version   = EXCLUDED.thresholds_version,
      last_updated_at      = NOW()
    `,
    [employeeId, vecSql, blend.nextSamplesCount, blend.nextTotalVoiceSec, nextIsDraft, qualityScore, blend.nextAvgIntraSim, normalizedSampleRate, normalizedCodec, thresholdsVersion],
  )

  await client.query(
    `
    UPDATE employees
    SET enrolled_calls_cnt = $1,
        clean_speech_sec   = $2,
        enrollment_status  = $3,
        is_shadow_enroll   = $4
    WHERE id = $5
    `,
    [nextCallsCnt, nextSpeechSec, nextStatus, nextShadowFlag, employeeId],
  )

  return {
    status: 'updated',
    emp,
    blendedVector: blend.blendedVector,
    nextCallsCnt,
    nextSpeechSec,
    qualityScore,
    avgIntraSimilarity: blend.nextAvgIntraSim,
    selfSimilarity: blend.selfSimilarity,
    isComplete: isCompleteNow,
    thresholdsVersion,
  }
}
