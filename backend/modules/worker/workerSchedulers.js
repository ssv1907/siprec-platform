// backend/modules/worker/workerSchedulers.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Background periodic maintenance schedulers hosted inside the AI worker process:
 * stale-job lease recovery (every 5 min), CUCM directory sync (every 30 min),
 * and nightly 23:00 CUCM Rolling Enrollment rotation.
 */

import { createLogger } from '../../core/logger.js'
import { syncCucmDirectory } from '../../scripts/sync-cucm.js'
import { recoverStuckProcessingJobs } from './queueQueries.js'
import { runNightlyCucmRotation } from '../../sources/cucm/rollingEnrollment.js'

const log = createLogger('WORKER-SCHED')

const STUCK_RECOVERY_INTERVAL_MS = 5 * 60 * 1000
const CUCM_SYNC_INTERVAL_MS = 30 * 60 * 1000

let isCucmSyncRunning = false
let isStuckRecoveryRunning = false
let lastNightlyRotationDate = ''

/** Reclaims orphaned `processing_jobs` locked by dead local PIDs or expired remote heartbeats. */
async function runStuckJobsCheck(isShuttingDown, hostname) {
  if (isShuttingDown() || isStuckRecoveryRunning) return
  isStuckRecoveryRunning = true
  try {
    const recovered = await recoverStuckProcessingJobs(hostname)
    if (recovered > 0) {
      log.warn(`Recovered ${recovered} jobs from completed worker processes.`)
    }
  } catch (err) {
    log.error('Error checking for stuck processing jobs:', err.message || err)
  } finally {
    isStuckRecoveryRunning = false
  }
}

/** Runs incremental CUCM directory & device synchronization if not already in flight. */
async function triggerScheduledCucmSync(isShuttingDown) {
  if (isShuttingDown() || isCucmSyncRunning) return
  isCucmSyncRunning = true
  try {
    await syncCucmDirectory()
  } catch (err) {
    log.error('Error during scheduled CUCM synchronization (every 30 minutes):', err)
  } finally {
    isCucmSyncRunning = false
  }
}

/** Triggers the once-per-day 23:00 CUCM recording disablement & auto-enrollment batch rotation. */
function tryNightlyRotation(isShuttingDown) {
  if (isShuttingDown()) return
  const now = new Date()
  if (now.getHours() < 23) return
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  if (lastNightlyRotationDate === todayKey) return
  lastNightlyRotationDate = todayKey
  runNightlyCucmRotation().catch((err) => {
    log.error('Error during nightly CUCM rotation:', err)
  })
}

/**
 * Registers unref'd periodic timers for stale job recovery, CUCM directory sync,
 * and nightly 23:00 Rolling Enrollment rotation.
 *
 * @param {() => boolean} isShuttingDown - Callback returning `true` once worker shutdown begins.
 * @param {string} hostname - Current worker machine hostname used for local PID liveness checks.
 * @returns {void}
 */
export function startWorkerSchedulers(isShuttingDown, hostname) {
  runStuckJobsCheck(isShuttingDown, hostname)
  setInterval(() => runStuckJobsCheck(isShuttingDown, hostname), STUCK_RECOVERY_INTERVAL_MS).unref?.()

  setTimeout(() => triggerScheduledCucmSync(isShuttingDown), 15_000).unref?.()
  setInterval(() => triggerScheduledCucmSync(isShuttingDown), CUCM_SYNC_INTERVAL_MS).unref?.()

  setInterval(() => tryNightlyRotation(isShuttingDown), 20_000).unref?.()
}
