// backend/modules/archive/archiveService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Background maintenance tasks for call audio storage:
 * compressing raw working WAVs into date-partitioned archive files, purging expired archives
 * past `RETENTION_DAYS`, and cleaning up orphaned `job_*` temporary worker directories.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from '../../core/config.js'
import { createLogger } from '../../core/logger.js'
import { compressToArchive } from '../worker/audioProcessor.js'
import { clearMissingWorkWavPath, clearPurgedArchivePath, markCallArchived, selectCallsPendingArchive, selectExpiredArchivedCalls } from './archiveQueries.js'

const log = createLogger('ARCHIVE-SERVICE')
const STALE_JOB_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Compresses up to 100 completed calls from temporary WAV files into `YYYY-MM-DD/*.mp4`
 * under `recordsArchiveDir`, updates database paths/sizes, and removes the source WAVs.
 *
 * @returns {Promise<number>} Number of calls successfully archived in this batch.
 */
export async function archivePendingCalls() {
  const rows = await selectCallsPendingArchive(100)
  let archivedCount = 0

  for (const row of rows) {
    const rawWavPath = row.work_wav_path
    try {
      await fs.access(rawWavPath)
    } catch {
      log.warn(`Original WAV not found for callId=${row.id} (${rawWavPath}), clearing link.`)
      await clearMissingWorkWavPath(row.id)
      continue
    }

    const datePrefix = new Date(row.started_at || Date.now()).toISOString().slice(0, 10)
    const archivePath = path.join(config.storage.recordsArchiveDir, datePrefix, `${path.parse(rawWavPath).name}.mp4`)

    try {
      await compressToArchive(rawWavPath, archivePath)
      const stat = await fs.stat(archivePath).catch(() => null)
      const archiveSizeBytes = stat ? stat.size : null
      await markCallArchived(row.id, archivePath, archiveSizeBytes)
      await fs.rm(rawWavPath, { force: true })
      archivedCount += 1
    } catch (err) {
      log.error(`Error archiving callId=${row.id}:`, err)
    }
  }

  return archivedCount
}

/**
 * Deletes archived audio files older than `config.storage.retentionDays` (up to 200 per batch),
 * clears their DB references, and removes empty date subdirectories.
 *
 * @returns {Promise<number>} Number of expired archive files purged.
 */
export async function purgeExpiredArchives() {
  const retentionDays = Number(config.storage.retentionDays || 180)
  if (0 >= retentionDays) return 0

  const expiredRows = await selectExpiredArchivedCalls(retentionDays, 200)
  let purgedCount = 0

  for (const row of expiredRows) {
    const archiveFile = row.archive_mp3_path
    try {
      await fs.rm(archiveFile, { force: true })
      await clearPurgedArchivePath(row.id)
      purgedCount += 1

      // Remove the YYYY-MM-DD subdirectory if it became empty (rmdir fails safely if non-empty)
      const parentDir = path.dirname(archiveFile)
      if (parentDir !== config.storage.recordsArchiveDir) {
        await fs.rmdir(parentDir).catch(() => {})
      }
    } catch (err) {
      log.warn(`Failed to delete expired file ${archiveFile}:`, err.message)
    }
  }

  return purgedCount
}

/**
 * Removes orphaned `job_*` temporary directories inside `workAudioDir` older than 24 hours.
 *
 * @returns {Promise<number>} Number of stale temporary directories removed.
 */
export async function purgeStaleWorkerTempDirs() {
  /** @type {import('node:fs').Dirent[]} */
  let entries = []
  try {
    entries = await fs.readdir(config.storage.workAudioDir, { withFileTypes: true })
  } catch {
    return 0
  }

  const cutoffMs = Date.now() - STALE_JOB_DIR_MAX_AGE_MS
  let cleanedCount = 0

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('job_')) continue
    const fullPath = path.join(config.storage.workAudioDir, entry.name)
    try {
      const stat = await fs.stat(fullPath)
      if (cutoffMs > stat.mtimeMs) {
        await fs.rm(fullPath, { recursive: true, force: true })
        cleanedCount += 1
      }
    } catch (err) {
      log.warn(`Failed to delete stale temporary folder ${fullPath}:`, err.message)
    }
  }

  return cleanedCount
}
