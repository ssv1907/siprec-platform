// backend/modules/siprec/siprecSessionFinalizer.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Entrypoint dispatcher for finalizing ended SIPREC sessions.
 * Waits briefly for FreeSWITCH WAV buffers to flush, discards ultra-short (< 1.0s) calls,
 * and delegates mixing/persistence to either `finalizeAdHocSession` or `finalizeOneOnOneSession`.
 */

import fs from 'node:fs/promises'
import { createLogger } from '../../core/logger.js'
import { finalizeAdHocSession } from './adHocSessionHandler.js'
import { finalizeOneOnOneSession } from './oneOnOneSessionHandler.js'
import { deleteDiscardedCall } from './siprecQueries.js'

const log = createLogger('SIPREC-FINALIZER')

/** Minimum wall-clock and audio duration in seconds required to retain a recorded call. */
export const MIN_VALID_CALL_DURATION_SEC = 1.0

/**
 * Best-effort deletion of temporary audio/manifest files, ignoring missing-file errors.
 *
 * @param {Array<string|null|undefined>} filePaths
 * @returns {Promise<void>}
 */
export async function cleanupFilesQuietly(filePaths) {
  for (const filePath of filePaths) {
    if (!filePath) continue
    await fs.unlink(filePath).catch(() => {})
  }
}

/** Reads the 44-byte RIFF/WAVE header to compute exact PCM audio duration in seconds. */
async function getWavDurationSec(filePath) {
  const fh = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(44)
    await fh.read(buf, 0, 44, 0)
    const numChannels = buf.readUInt16LE(22)
    const sampleRate = buf.readUInt32LE(24)
    const bitsPerSample = buf.readUInt16LE(34)
    const st = await fh.stat()
    const byteRate = sampleRate * numChannels * (bitsPerSample / 8)
    if (!byteRate) return 0
    return (st.size - 44) / byteRate
  } finally {
    await fh.close()
  }
}

/**
 * Finalizes a completed SIPREC call context once all legs have hung up (or during shutdown).
 *
 * @param {Object} callCtx - Active SIPREC session state from `siprecSessionRegistry`.
 * @param {Object} [options={}]
 * @param {boolean} [options.skipFlushDelay=false] - Skip the 250ms WAV buffer flush delay (used on SIGTERM/SIGINT).
 * @returns {Promise<number|string|null>} Persisted `calls.id`, or `null` if discarded/failed.
 */
export async function finalizeSiprecSession(callCtx, { skipFlushDelay = false } = {}) {
  const endedAt = callCtx.lastLegEndedAt || new Date()
  const durationSec = Number(Math.max(0, (endedAt.getTime() - callCtx.startedAt.getTime()) / 1000).toFixed(2))

  // Allow FreeSWITCH a brief grace period to close and flush the final WAV frames to disk
  if (!skipFlushDelay) {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  if (MIN_VALID_CALL_DURATION_SEC > durationSec) {
    await cleanupFilesQuietly(callCtx.recordedLegFiles)
    await deleteDiscardedCall(callCtx.callRowId)
    log.info(`Short SIPREC session discarded without database recording: sessionKey=${callCtx.sessionKey}, duration=${durationSec}s.`)
    return null
  }

  const helpers = {
    endedAt,
    durationSec,
    minDurationSec: MIN_VALID_CALL_DURATION_SEC,
    getWavDurationSec,
    cleanupFilesQuietly,
  }

  if (callCtx.callType === 'adhoc' || (callCtx.callType === 'conference' && callCtx.bridgeId)) {
    return finalizeAdHocSession(callCtx, helpers)
  }

  return finalizeOneOnOneSession(callCtx, helpers)
}
