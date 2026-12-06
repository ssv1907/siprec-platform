// backend/modules/worker/stuckJobsRecovery.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Stale AI worker job recovery engine.
 * Reclaims `processing_jobs` stuck in `'locked'` state by verifying local process liveness
 * via `process.kill(pid, 0)`, enforcing hard lease caps against PID reuse, and failing
 * jobs that have exhausted `max_attempts` across worker crashes.
 */

import { withTransaction } from '../../core/db.js'

const REMOTE_WORKER_STUCK_INTERVAL = '90 minutes'
const LOCAL_HARD_STUCK_INTERVAL = '6 hours'

/**
 * Refreshes `locked_at = NOW()` inside a transaction for an active `'locked'` job.
 *
 * @param {string|number} jobId - `processing_jobs.id`.
 * @returns {Promise<void>}
 */
export async function touchProcessingJobHeartbeat(jobId) {
  await withTransaction(async (client) => {
    await client.query(
      `
      UPDATE processing_jobs
      SET locked_at = NOW()
      WHERE id = $1 AND status = 'locked'
      `,
      [jobId],
    )
  })
}

/** Checks whether a local OS process `pid` exists using signal `0` (`EPERM` means alive under another user). */
function isLocalProcessAlive(pid) {
  const numPid = Number(pid)
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return false
  }
  try {
    process.kill(numPid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/** Parses `'hostname-pid'` worker lease identifiers into `{ host, pid }`. */
function parseWorkerId(workerId) {
  const raw = String(workerId || '').trim()
  const lastDashIdx = raw.lastIndexOf('-')
  if (lastDashIdx <= 0) {
    return { host: raw, pid: null }
  }
  const host = raw.slice(0, lastDashIdx)
  const pid = Number(raw.slice(lastDashIdx + 1))
  return {
    host,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
  }
}

const STALE_RESET_SET = `
  status           = 'pending',
  worker_id        = NULL,
  locked_at        = NULL,
  stage_started_at = NULL,
  stage_timings_ms = '{}'::jsonb
`
/**
 * Scans `'locked'` jobs in `processing_jobs` using `FOR UPDATE SKIP LOCKED` and recovers stale tasks:
 * - Immediately reclaims or fails jobs owned by dead PIDs on `currentHostname`.
 * - Enforces a 6-hour hard lease cap on live local PIDs to guard against OS PID reuse.
 * - Reclaims remote-host jobs whose heartbeat expired (`> 90 minutes`).
 * - Resets corresponding `calls` rows back to `'queued'`.
 *
 * @param {string} [currentHostname=''] - Hostname of the local node running the recovery check.
 * @returns {Promise<number>} Count of unique call records requeued for processing.
 */
export async function recoverStuckProcessingJobs(currentHostname = '') {
  return withTransaction(async (client) => {
    const lockedRes = await client.query(
      `
      SELECT id, call_id, worker_id, locked_at
      FROM processing_jobs
      WHERE status = 'locked'
      FOR UPDATE SKIP LOCKED
      `,
    )

    /** @type {number[]} */
    const staleJobIds = []
    /** @type {number[]} */
    const staleCallIds = []

    /** @type {number[]} */
    const aliveLocalJobIds = []
    /** @type {number[]} */
    const aliveLocalCallIds = []

    for (const row of lockedRes.rows) {
      if (!row.call_id) continue
      const { host, pid } = parseWorkerId(row.worker_id)

      if (currentHostname && host === currentHostname) {
        if (!pid || !isLocalProcessAlive(pid)) {
          staleJobIds.push(Number(row.id))
          staleCallIds.push(Number(row.call_id))
        } else {
          aliveLocalJobIds.push(Number(row.id))
          aliveLocalCallIds.push(Number(row.call_id))
        }
        continue
      }

      if (!row.worker_id) {
        staleJobIds.push(Number(row.id))
        staleCallIds.push(Number(row.call_id))
      }
    }

    // Reclaim jobs on live local PIDs only if they exceed the 6h hard cap (guards against OS PID reuse)
    if (aliveLocalJobIds.length > 0) {
      const hardCapRes = await client.query(
        `
        UPDATE processing_jobs
        SET ${STALE_RESET_SET},
            last_error = COALESCE(last_error || '; ', '') || 'Recovered: local PID alive but lease expired (PID reuse protection)'
        WHERE id = ANY($1::bigint[])
          AND locked_at < NOW() - ($2)::interval
        RETURNING id
        `,
        [aliveLocalJobIds, LOCAL_HARD_STUCK_INTERVAL],
      )

      const recoveredIds = new Set(hardCapRes.rows.map((r) => Number(r.id)))
      for (let i = aliveLocalJobIds.length - 1; i >= 0; i -= 1) {
        if (!recoveredIds.has(aliveLocalJobIds.at(i) ?? -1)) {
          aliveLocalJobIds.splice(i, 1)
          aliveLocalCallIds.splice(i, 1)
        }
      }
      for (const cid of aliveLocalCallIds) {
        staleCallIds.push(cid)
      }
    }

    if (staleJobIds.length > 0) {
      // Permanently fail jobs that have exhausted max_attempts across worker crashes
      const exhaustedRes = await client.query(
        `
        UPDATE processing_jobs
        SET status = 'failed',
            worker_id = NULL,
            locked_at = NULL,
            stage_started_at = NULL,
            last_error = COALESCE(last_error || '; ', '') || 'Failed after repeated worker crashes',
            updated_at = NOW()
        WHERE id = ANY($1::bigint[])
          AND attempts >= max_attempts
        RETURNING call_id
        `,
        [staleJobIds],
      )
      const exhaustedCallIds = exhaustedRes.rows.map((r) => r.call_id)
      if (exhaustedCallIds.length > 0) {
        await client.query(
          `
          UPDATE calls
          SET status = 'failed',
              error_message = 'Worker crashed repeatedly during processing',
              updated_at = NOW()
          WHERE id = ANY($1::bigint[])
          `,
          [exhaustedCallIds],
        )
      }

      await client.query(
        `
        UPDATE processing_jobs
        SET ${STALE_RESET_SET},
            last_error = COALESCE(last_error || '; ', '') || 'Recovered after dead worker PID'
        WHERE id = ANY($1::bigint[])
          AND attempts < max_attempts
        `,
        [staleJobIds],
      )
    }

    // Reclaim jobs locked by remote hosts whose heartbeat lease expired (> 90m)
    const remoteRes = await client.query(
      `
      UPDATE processing_jobs
      SET ${STALE_RESET_SET},
          last_error = COALESCE(last_error || '; ', '') || 'Recovered: no worker heartbeat'
      WHERE status = 'locked'
        AND locked_at < NOW() - ($1)::interval
      RETURNING call_id
      `,
      [REMOTE_WORKER_STUCK_INTERVAL],
    )

    for (const r of remoteRes.rows) {
      if (r.call_id) staleCallIds.push(Number(r.call_id))
    }

    const uniqueCallIds = Array.from(new Set(staleCallIds.filter((id) => Number.isInteger(id) && id > 0)))
    if (uniqueCallIds.length > 0) {
      await client.query(`UPDATE calls SET status = 'queued' WHERE id = ANY($1::bigint[])`, [uniqueCallIds])
    }

    return uniqueCallIds.length
  })
}
