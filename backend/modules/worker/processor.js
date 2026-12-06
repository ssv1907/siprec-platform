// backend/modules/worker/processor.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Background AI worker daemon entrypoint.
 * Starts periodic maintenance schedulers, polls PostgreSQL `processing_jobs` with
 * lease heartbeats and retry/backoff error handling, and performs graceful shutdown
 * waiting up to `SHUTDOWN_GRACE_MS` for any in-flight job to complete.
 */

import os from 'node:os'
import { closePool } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { processSingleJob } from './pipelineRunner.js'
import { claimNextProcessingJob, handleProcessingJobFailure, releaseProcessingJob, touchProcessingJobHeartbeat } from './queueQueries.js'
import { startWorkerSchedulers } from './workerSchedulers.js'

const log = createLogger('AI-WORKER')
const WORKER_HOST = os.hostname()
const WORKER_ID = `${WORKER_HOST}-${process.pid}`
const POLL_INTERVAL_MS = 2500
const HEARTBEAT_INTERVAL_MS = 30_000
const SHUTDOWN_GRACE_MS = 5 * 60_000

let isShuttingDown = false
/** @type {Promise<void>|null} */
let activeJobPromise = null

/** Main polling loop claiming pending jobs, maintaining heartbeats, and recording failures. */
async function runWorkerLoop() {
  try {
    startWorkerSchedulers(() => isShuttingDown, WORKER_HOST)
  } catch (schedErr) {
    log.error('Error starting background schedulers (loop continues):', schedErr)
  }
  log.info(`AI worker (${WORKER_ID}) started and waiting for tasks from processing_jobs...`)

  while (!isShuttingDown) {
    /** @type {any} */
    let job = null
    try {
      job = await claimNextProcessingJob(WORKER_ID)

      // Release immediately if a shutdown signal arrived while claimNextProcessingJob was awaiting DB
      if (isShuttingDown) {
        if (job) {
          await releaseProcessingJob(job.jobId, job.call?.id).catch((err) => log.error(`Failed to release job ${job.jobId} on shutdown:`, err))
        }
        break
      }

      if (!job) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
        continue
      }

      // Keep locked_at fresh every 30s so long-running jobs are not reclaimed as stale
      const hb = setInterval(() => {
        touchProcessingJobHeartbeat(job.jobId).catch((hbErr) => log.warn(`Heartbeat for job ${job.jobId} failed:`, hbErr?.message || hbErr))
      }, HEARTBEAT_INTERVAL_MS)

      activeJobPromise = processSingleJob(job).finally(() => clearInterval(hb))
      try {
        await activeJobPromise
      } catch (jobErr) {
        log.error(`Error processing call callId=${job.call.id} (attempt ${job.attempts}/${job.maxAttempts}):`, jobErr)
        try {
          await handleProcessingJobFailure({
            jobId: job.jobId,
            callId: job.call.id,
            attempts: job.attempts,
            maxAttempts: job.maxAttempts,
            err: jobErr,
          })
        } catch (failErr) {
          log.error(`Failed to record job failure ${job.jobId} (task will remain locked until recovery):`, failErr)
        }
      } finally {
        activeJobPromise = null
      }
    } catch (loopErr) {
      log.error('Error in AI worker queue loop:', loopErr)
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS * 2))
    }
  }
}

/** Graceful termination handler waiting for the current AI job before closing the DB pool. */
async function shutdown(signal) {
  if (isShuttingDown) return
  log.info(`Received signal ${signal}, waiting for current task (grace ${SHUTDOWN_GRACE_MS / 1000}s)...`)
  isShuttingDown = true

  if (activeJobPromise) {
    const grace = new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS).unref())
    await Promise.race([activeJobPromise.catch(() => {}), grace])
  }

  try {
    await closePool()
  } catch (err) {
    log.error('Error closing database pool on shutdown:', err)
  }
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

runWorkerLoop().catch(async (err) => {
  log.error('Fatal error in AI worker loop:', err)
  try {
    await closePool()
  } catch {
    // Ignore pool close errors during fatal exit
  }
  process.exit(1)
})
