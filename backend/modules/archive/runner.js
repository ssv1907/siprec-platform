// backend/modules/archive/runner.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Standalone CLI entrypoint for scheduled audio archival and storage cleanup
 * (intended to be invoked periodically via cron or a systemd timer).
 * Executes one full maintenance pass and drains the PostgreSQL pool before exiting.
 */

import { closePool } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { archivePendingCalls, purgeExpiredArchives, purgeStaleWorkerTempDirs } from './archiveService.js'

const log = createLogger('ARCHIVER')

/**
 * Runs a single sequential maintenance cycle: compresses pending WAV files,
 * purges expired archive recordings, and cleans up stale worker temp directories.
 *
 * @returns {Promise<void>}
 */
export async function runArchiveCycle() {
  const archived = await archivePendingCalls()
  const purged = await purgeExpiredArchives()
  const cleanedTemp = await purgeStaleWorkerTempDirs()
  if (archived > 0 || purged > 0 || cleanedTemp > 0) {
    log.info(`Archiving completed: compressed=${archived}, deleted by expiration=${purged}, cleaned stale job_*=${cleanedTemp}`)
  }
}

runArchiveCycle()
  .catch((err) => {
    log.error('Critical archiving error:', err)
    process.exitCode = 1
  })
  .finally(async () => {
    await closePool()
  })
