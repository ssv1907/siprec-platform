// backend/modules/worker/queueQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview PostgreSQL job queue queries for the AI worker (`processing_jobs` and `calls`).
 * Implements adaptive FIFO vs Shortest-Job-First (SJF) job claiming with anti-starvation aging
 * and external GPU burst prioritization, lease heartbeats, stage telemetry, and retry/failure state transitions.
 */

import { query, withTransaction } from '../../core/db.js'
import { THRESHOLDS_VERSION } from '../biometrics/index.js'
import { recoverStuckProcessingJobs } from './stuckJobsRecovery.js'

export { recoverStuckProcessingJobs }

const SHORT_JOB_PRIORITY_QUEUE_THRESHOLD = 10
const DEFAULT_MAX_ATTEMPTS = 3

const CLAIM_JOB_COLUMNS = `id, call_id, attempts, COALESCE(max_attempts, $1) AS max_attempts`

// Shortest-Job-First query used when queue backlog exceeds SHORT_JOB_PRIORITY_QUEUE_THRESHOLD:
// tier 0 = aged > 1h (prevents starvation), tier 1 = >= 300s eligible for external GPU offload, tier 2 = shortest first
const SJF_CLAIM_SQL = `
  SELECT ${CLAIM_JOB_COLUMNS}
  FROM processing_jobs
  WHERE id = (
    SELECT pj.id
    FROM processing_jobs pj
    JOIN calls c ON c.id = pj.call_id
    WHERE pj.status = 'pending'
    ORDER BY
      CASE
        WHEN pj.created_at < NOW() - INTERVAL '1 hour' THEN 0
        WHEN COALESCE(c.duration_sec, 0) >= 300
             AND COALESCE((SELECT (value->>'externalAsrEnabled')::boolean FROM platform_settings WHERE key = 'ai_runtime'), false) = true
        THEN 1
        ELSE 2
      END ASC,
      COALESCE(c.duration_sec, 999999) ASC,
      pj.created_at ASC
    LIMIT 1
  )
  FOR UPDATE SKIP LOCKED
`

const FIFO_CLAIM_SQL = `
  SELECT ${CLAIM_JOB_COLUMNS}
  FROM processing_jobs
  WHERE status = 'pending'
  ORDER BY created_at ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1
`

/**
 * Counts currently queued (`'pending'`) and in-flight (`'locked'`) jobs in `processing_jobs`.
 *
 * @returns {Promise<number>}
 */
export async function countPendingProcessingJobs() {
  const res = await query(`SELECT COUNT(*)::int AS total FROM processing_jobs WHERE status IN ('pending', 'locked')`)
  return res.rows.at(0)?.total ?? 0
}

/**
 * @typedef {Object} ClaimedJobBundle
 * @property {number|string} jobId
 * @property {number} attempts
 * @property {number} maxAttempts
 * @property {Object} call
 * @property {Object[]} participants
 */

/**
 * Atomically claims the next pending job using `FOR UPDATE SKIP LOCKED` (switching from FIFO to SJF
 * when backlog exceeds `SHORT_JOB_PRIORITY_QUEUE_THRESHOLD`), transitions the call to `'processing'`,
 * and loads call metadata plus enriched `call_participants` with DB endpoint binding flags.
 *
 * @param {string} workerId - Unique identifier of the claiming worker (`hostname-pid`).
 * @returns {Promise<ClaimedJobBundle|null>} Claimed job bundle, or `null` if the queue is empty.
 */
export async function claimNextProcessingJob(workerId) {
  return withTransaction(async (client) => {
    const cntRes = await client.query(`SELECT COUNT(*)::int AS pending_cnt FROM processing_jobs WHERE status = 'pending'`)
    const pendingCount = cntRes.rows.at(0)?.pending_cnt ?? 0

    const jobSql = pendingCount > SHORT_JOB_PRIORITY_QUEUE_THRESHOLD ? SJF_CLAIM_SQL : FIFO_CLAIM_SQL
    const job = (await client.query(jobSql, [DEFAULT_MAX_ATTEMPTS])).rows.at(0)
    if (!job) {
      return null
    }

    await client.query(
      `
      UPDATE processing_jobs
      SET status = 'locked',
          current_stage = 'diarization',
          stage_started_at = NOW(),
          stage_timings_ms = '{}'::jsonb,
          thresholds_version = $1,
          worker_id = $2,
          locked_at = NOW(),
          attempts = attempts + 1
      WHERE id = $3
      `,
      [THRESHOLDS_VERSION, workerId, job.id],
    )

    const call = (
      await client.query(
        `SELECT id, siprec_session_id, cucm_call_id, cms_call_id, cms_space_uri,
              call_type, caller_dn, callee_dn, duration_sec, started_at, work_wav_path
       FROM calls WHERE id = $1 LIMIT 1`,
        [job.call_id],
      )
    ).rows.at(0)

    if (!call) {
      await client.query(`UPDATE processing_jobs SET status = 'failed', stage_started_at = NULL, last_error = 'Call record not found' WHERE id = $1`, [job.id])
      return null
    }

    await client.query(`UPDATE calls SET status = 'processing' WHERE id = $1`, [call.id])

    const participants = (
      await client.query(
        `
      SELECT cp.id, cp.employee_id, cp.channel_role, cp.speaker_label, cp.display_name, cp.sip_aor,
             cp.is_former_employee, cp.identification_src,
             e.full_name AS employee_full_name, e.is_active AS employee_is_active,
             e.enrollment_status, e.is_shadow_enroll,
             EXISTS (
               SELECT 1
               FROM employee_endpoints ep
               WHERE ep.employee_id = cp.employee_id
                 AND ep.is_active = TRUE
                 AND (
                   COALESCE(cp.sip_aor, '') = ''
                   OR cp.sip_aor ILIKE ('%' || ep.dn || '%')
                 )
             ) AS has_db_endpoint_binding
      FROM call_participants cp
      LEFT JOIN employees e ON e.id = cp.employee_id
      WHERE cp.call_id = $1
      ORDER BY cp.id ASC
      `,
        [call.id],
      )
    ).rows

    return {
      jobId: job.id,
      attempts: Number(job.attempts) + 1,
      maxAttempts: Number(job.max_attempts),
      call,
      participants,
    }
  })
}

/**
 * Refreshes `locked_at = NOW()` for an actively running job so stale-job recovery does not reclaim it.
 *
 * @param {string|number} jobId - `processing_jobs.id`.
 * @returns {Promise<void>}
 */
export async function touchProcessingJobHeartbeat(jobId) {
  await query(`UPDATE processing_jobs SET locked_at = NOW() WHERE id = $1 AND status = 'locked'`, [jobId])
}

/**
 * Releases a claimed job back to `'pending'` without consuming an attempt (used during graceful shutdown).
 *
 * @param {string|number} jobId - `processing_jobs.id`.
 * @param {string|number|null} [callId=null] - Optional associated `calls.id` to reset to `'queued'`.
 * @returns {Promise<void>}
 */
export async function releaseProcessingJob(jobId, callId = null) {
  await query(
    `
    UPDATE processing_jobs
    SET status           = 'pending',
        worker_id        = NULL,
        locked_at        = NULL,
        stage_started_at = NULL,
        current_stage    = 'diarization',
        attempts         = GREATEST(attempts - 1, 0)
    WHERE id = $1
    `,
    [jobId],
  )
  if (callId) {
    await query(`UPDATE calls SET status = 'queued' WHERE id = $1`, [callId])
  }
}

/**
 * Updates the current pipeline stage name and optionally persists cumulative stage duration telemetry.
 *
 * @param {string|number} jobId - `processing_jobs.id`.
 * @param {string} stage - Stage identifier (`'audio_prep'`, `'diarization'`, `'biometrics'`, `'asr'`, `'llm_summary'`).
 * @param {Record<string, any>|null} [stageTimingsMs=null] - Optional stage timing map serialized to `stage_timings_ms`.
 * @returns {Promise<void>}
 */
export async function updateProcessingStage(jobId, stage, stageTimingsMs = null) {
  const setTimings = stageTimingsMs && typeof stageTimingsMs === 'object'
  await query(
    `
    UPDATE processing_jobs
    SET current_stage = $1, stage_started_at = NOW()${setTimings ? ', stage_timings_ms = $2::jsonb' : ''}
    WHERE id = ${setTimings ? '$3' : '$2'}
    `,
    setTimings ? [stage, JSON.stringify(stageTimingsMs), jobId] : [stage, jobId],
  )
}

/**
 * Records a job processing error and either requeues the job (`'pending'`) if `attempts < maxAttempts`
 * or marks both the job and call record as `'failed'`.
 *
 * @param {Object} params
 * @param {string|number} params.jobId - `processing_jobs.id`.
 * @param {string|number} params.callId - `calls.id`.
 * @param {number} params.attempts - Current attempt count.
 * @param {number} params.maxAttempts - Maximum allowed attempts before terminal failure.
 * @param {any} params.err - Caught error object or message.
 * @returns {Promise<void>}
 */
export async function handleProcessingJobFailure({ jobId, callId, attempts, maxAttempts, err }) {
  const safeAttempts = Number.isFinite(Number(attempts)) ? Number(attempts) : 0
  const safeMax = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Number(maxAttempts) : DEFAULT_MAX_ATTEMPTS
  const errMsg = String(err?.message || err).slice(0, 1000)
  const canRetry = safeMax > safeAttempts

  await withTransaction(async (client) => {
    if (canRetry) {
      await client.query(
        `
        UPDATE processing_jobs
        SET status = 'pending', worker_id = NULL, locked_at = NULL,
            stage_started_at = NULL, current_stage = 'diarization', last_error = $1
        WHERE id = $2
        `,
        [errMsg, jobId],
      )
      await client.query(`UPDATE calls SET status = 'queued', error_message = $1 WHERE id = $2`, [errMsg, callId])
    } else {
      await client.query(`UPDATE processing_jobs SET status = 'failed', locked_at = NULL, stage_started_at = NULL, last_error = $1 WHERE id = $2`, [errMsg, jobId])
      await client.query(`UPDATE calls SET status = 'failed', error_message = $1 WHERE id = $2`, [errMsg, callId])
    }
  })
}

/**
 * Marks a call record as `'failed'` with a diagnostic error message.
 *
 * @param {string|number} callId - Call record ID.
 * @param {string} errorMessage - Failure description.
 * @returns {Promise<void>}
 */
export async function markCallFailed(callId, errorMessage) {
  await query(`UPDATE calls SET status = 'failed', error_message = $1 WHERE id = $2`, [String(errorMessage || 'Unknown error'), callId])
}
