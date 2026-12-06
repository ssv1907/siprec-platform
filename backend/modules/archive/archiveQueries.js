// backend/modules/archive/archiveQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Database queries for the audio archival and retention lifecycle.
 * Tracks completed calls awaiting WAV-to-MP3 compression and expired MP3 archives due for cleanup.
 */

import { query } from '../../core/db.js'

/**
 * Fetches completed calls that still have a temporary WAV file on disk and have not been archived yet.
 *
 * @param {number} [limit=100] - Maximum number of calls to fetch per batch.
 * @returns {Promise<Array<{ id: string|number, work_wav_path: string, started_at: Date }>>}
 */
export async function selectCallsPendingArchive(limit = 100) {
  const res = await query(
    `
    SELECT id, work_wav_path, started_at
    FROM calls
    WHERE status = 'completed'
      AND work_wav_path IS NOT NULL
      AND archive_mp3_path IS NULL
    ORDER BY started_at ASC
    LIMIT $1
    `,
    [limit],
  )
  return res.rows
}

/**
 * Clears `work_wav_path` when the source WAV file is missing from disk so the worker stops retrying it.
 *
 * @param {string|number} callId - Call record ID.
 * @returns {Promise<void>}
 */
export async function clearMissingWorkWavPath(callId) {
  await query(`UPDATE calls SET work_wav_path = NULL WHERE id = $1`, [callId])
}

/**
 * Records the archived MP3 path, updates file size, and clears `work_wav_path` after successful conversion.
 *
 * @param {string|number} callId - Call record ID.
 * @param {string} archivePath - Filesystem path to the compressed MP3 file.
 * @param {number|null} [archiveSizeBytes=null] - Size of the archived MP3 in bytes.
 * @returns {Promise<void>}
 */
export async function markCallArchived(callId, archivePath, archiveSizeBytes = null) {
  await query(
    `
    UPDATE calls
    SET archive_mp3_path = $1,
        audio_size_bytes = COALESCE($2, audio_size_bytes),
        work_wav_path    = NULL
    WHERE id = $3
    `,
    [archivePath, archiveSizeBytes, callId],
  )
}

/**
 * Fetches archived calls older than `retentionDays` whose MP3 files should be purged from disk.
 *
 * @param {number} retentionDays - Retention period in days.
 * @param {number} [limit=200] - Maximum number of expired records to fetch per batch.
 * @returns {Promise<Array<{ id: string|number, archive_mp3_path: string }>>}
 */
export async function selectExpiredArchivedCalls(retentionDays, limit = 200) {
  const res = await query(
    `
    SELECT id, archive_mp3_path
    FROM calls
    WHERE archive_mp3_path IS NOT NULL
      AND started_at < NOW() - ($1::int * INTERVAL '1 day')
    ORDER BY started_at ASC
    LIMIT $2
    `,
    [retentionDays, limit],
  )
  return res.rows
}

/**
 * Clears `archive_mp3_path` after the expired archive file has been deleted from storage.
 *
 * @param {string|number} callId - Call record ID.
 * @returns {Promise<void>}
 */
export async function clearPurgedArchivePath(callId) {
  await query(`UPDATE calls SET archive_mp3_path = NULL WHERE id = $1`, [callId])
}
