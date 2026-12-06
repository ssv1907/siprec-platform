// backend/modules/biometrics/voiceprintMergeQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Database queries for detecting near-duplicate voiceprints across active employees
 * and transactionally merging duplicate employee profiles (call history, voiceprints, and endpoints).
 */

import pgvector from 'pgvector/pg'
import { query } from '../../core/db.js'

/**
 * Finds pairs of active, enrolled employees whose voiceprint cosine similarity meets or exceeds `minSimilarity`.
 * Uses `vp1.employee_id < vp2.employee_id` to return each unordered pair once, ordered by highest similarity.
 *
 * @param {number} [minSimilarity=0.85] - Minimum cosine similarity threshold (`0..1`).
 * @returns {Promise<Array<{
 *   sourceEmployeeId: string|number,
 *   sourceFullName: string,
 *   sourceCucmUserId: string|null,
 *   sourceDepartment: string|null,
 *   targetEmployeeId: string|number,
 *   targetFullName: string,
 *   targetCucmUserId: string|null,
 *   targetDepartment: string|null,
 *   similarity: string
 * }>>}
 */
export async function selectVoiceprintDuplicates(minSimilarity = 0.85) {
  const res = await query(
    `
    SELECT
      vp1.employee_id AS "sourceEmployeeId",
      e1.full_name    AS "sourceFullName",
      e1.cucm_userid  AS "sourceCucmUserId",
      e1.department   AS "sourceDepartment",
      vp2.employee_id AS "targetEmployeeId",
      e2.full_name    AS "targetFullName",
      e2.cucm_userid  AS "targetCucmUserId",
      e2.department   AS "targetDepartment",
      ROUND((1 - (vp1.embedding <=> vp2.embedding))::numeric, 3) AS similarity
    FROM voiceprints vp1
    JOIN voiceprints vp2 ON vp1.employee_id < vp2.employee_id
    JOIN employees e1 ON e1.id = vp1.employee_id
    JOIN employees e2 ON e2.id = vp2.employee_id
    WHERE e1.is_active = TRUE AND e1.enrollment_status = 'enrolled'
      AND e2.is_active = TRUE AND e2.enrollment_status = 'enrolled'
      AND (1 - (vp1.embedding <=> vp2.embedding)) >= $1
    ORDER BY similarity DESC
    LIMIT 100
    `,
    [minSimilarity],
  )
  return res.rows
}

/**
 * Merges `sourceEmployeeId` into `targetEmployeeId` within an active database transaction:
 * 1. Locks both employee rows (`FOR UPDATE`).
 * 2. Reassigns `call_participants` to `targetEmployeeId` and recalculates `calls.has_former_employee`.
 * 3. Computes a sample-weighted L2-normalized centroid voiceprint if both have embeddings, or transfers `source`'s voiceprint.
 * 4. Moves `employee_endpoints`, aggregates enrollment counters on `target`, and deactivates/resets `source`.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {Object} params
 * @param {string|number} params.sourceEmployeeId - Duplicate employee ID to absorb and deactivate.
 * @param {string|number} params.targetEmployeeId - Primary employee ID to retain.
 * @param {(vec: number[]) => number[]} params.normalizeFn - L2 normalization function applied to the merged vector.
 * @returns {Promise<{
 *   source: Object,
 *   target: Object,
 *   participantsMovedCount: number,
 *   affectedCallsCount: number,
 *   movedEndpointsCount: number,
 *   hasVoiceprint: boolean
 * }|null>} Merge summary, or `null` if either employee record does not exist.
 */
export async function executeEmployeeMergeInTx(client, { sourceEmployeeId, targetEmployeeId, normalizeFn }) {
  const empRes = await client.query(
    `
    SELECT id, cucm_userid, full_name, is_active, is_permanent_rec, enrollment_status, enrolled_calls_cnt, clean_speech_sec
    FROM employees
    WHERE id = ANY($1::bigint[])
    FOR UPDATE
    `,
    [[sourceEmployeeId, targetEmployeeId]],
  )

  const source = empRes.rows.find((r) => Number(r.id) === Number(sourceEmployeeId))
  const target = empRes.rows.find((r) => Number(r.id) === Number(targetEmployeeId))

  if (!source || !target) {
    return null
  }

  const participantsMoved = await client.query(
    `
    UPDATE call_participants
    SET employee_id        = $1,
        display_name       = $2,
        is_former_employee = CASE WHEN $3::boolean THEN FALSE ELSE is_former_employee END
    WHERE employee_id = $4
    RETURNING call_id
    `,
    [targetEmployeeId, target.full_name, target.is_active, sourceEmployeeId],
  )

  const affectedCallIds = [...new Set(participantsMoved.rows.map((r) => Number(r.call_id)))]

  if (affectedCallIds.length > 0) {
    await client.query(
      `
      UPDATE calls c
      SET has_former_employee = EXISTS (
        SELECT 1
        FROM call_participants cp
        WHERE cp.call_id = c.id
          AND cp.is_former_employee = TRUE
      )
      WHERE c.id = ANY($1::bigint[])
      `,
      [affectedCallIds],
    )
  }

  const embRes = await client.query(
    `
    SELECT employee_id, embedding::text AS vec_text, samples_count, total_speech_sec
    FROM voiceprints
    WHERE employee_id = ANY($1::bigint[])
    FOR UPDATE
    `,
    [[sourceEmployeeId, targetEmployeeId]],
  )

  const srcEmb = embRes.rows.find((r) => Number(r.employee_id) === Number(sourceEmployeeId))
  const tgtEmb = embRes.rows.find((r) => Number(r.employee_id) === Number(targetEmployeeId))

  if (srcEmb && tgtEmb) {
    const v1 = JSON.parse(srcEmb.vec_text)
    const v2 = JSON.parse(tgtEmb.vec_text)
    const w1 = Number(srcEmb.samples_count || 1)
    const w2 = Number(tgtEmb.samples_count || 1)
    // Sample-weighted centroid merge of the two L2-normalized voiceprints
    const merged = normalizeFn(v1.map((val, idx) => (val * w1 + (v2.at(idx) ?? 0) * w2) / (w1 + w2)))
    const mergedSpeechSec = Number((Number(srcEmb.total_speech_sec || 0) + Number(tgtEmb.total_speech_sec || 0)).toFixed(2))
    const mergedSamplesCount = w1 + w2

    await client.query(
      `
      UPDATE voiceprints
      SET embedding        = $1::vector,
          samples_count    = $2,
          total_speech_sec = $3,
          last_updated_at  = NOW()
      WHERE employee_id = $4
      `,
      [pgvector.toSql(merged), mergedSamplesCount, mergedSpeechSec, targetEmployeeId],
    )

    await client.query(`DELETE FROM voiceprints WHERE employee_id = $1`, [sourceEmployeeId])
  } else if (srcEmb && !tgtEmb) {
    // Target has no voiceprint yet: transfer ownership directly without re-normalizing
    await client.query(
      `
      UPDATE voiceprints
      SET employee_id     = $1,
          last_updated_at = NOW()
      WHERE employee_id = $2
      `,
      [targetEmployeeId, sourceEmployeeId],
    )
  }

  const endpointsMoved = await client.query(
    `
    UPDATE employee_endpoints
    SET employee_id = $1
    WHERE employee_id = $2
    `,
    [targetEmployeeId, sourceEmployeeId],
  )

  const totalCallsCnt = Number(target.enrolled_calls_cnt || 0) + Number(source.enrolled_calls_cnt || 0)
  const totalCleanSec = Number((Number(target.clean_speech_sec || 0) + Number(source.clean_speech_sec || 0)).toFixed(2))
  const mergedStatus = target.enrollment_status === 'enrolled' || source.enrollment_status === 'enrolled' ? 'enrolled' : totalCallsCnt > 0 ? 'enrolling' : target.enrollment_status

  await client.query(
    `
    UPDATE employees
    SET is_permanent_rec   = (is_permanent_rec OR $1::boolean),
        enrolled_calls_cnt = $2,
        clean_speech_sec   = $3,
        enrollment_status  = $4
    WHERE id = $5
    `,
    [Boolean(source.is_permanent_rec), totalCallsCnt, totalCleanSec, mergedStatus, targetEmployeeId],
  )

  // Deactivate the absorbed duplicate profile and reset its biometric state
  await client.query(
    `
    UPDATE employees
    SET is_active          = FALSE,
        is_permanent_rec   = FALSE,
        enrollment_status  = 'none',
        enrolled_calls_cnt = 0,
        clean_speech_sec   = 0
    WHERE id = $1
    `,
    [sourceEmployeeId],
  )

  return {
    source,
    target,
    participantsMovedCount: participantsMoved.rowCount || 0,
    affectedCallsCount: affectedCallIds.length,
    movedEndpointsCount: endpointsMoved.rowCount || 0,
    hasVoiceprint: Boolean(srcEmb || tgtEmb),
  }
}
