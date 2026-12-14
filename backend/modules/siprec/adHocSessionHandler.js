// backend/modules/siprec/adHocSessionHandler.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Post-call finalizer for CUCM Ad-Hoc conference SIPREC sessions.
 * Mixes individual recorded leg tracks via `buildAdHocAudioBundle`, filters out empty or
 * too-short recordings, promotes the call record to `'adhoc'`, and enqueues it for AI processing.
 */

import { createLogger } from '../../core/logger.js'
import { buildAdHocAudioBundle } from './adHocAudioMixer.js'
import { createIncomingSiprecCall, deleteDiscardedCall, enqueueCallForAiProcessing, promoteCallToAdHoc } from './siprecQueries.js'

const log = createLogger('ADHOC-FINALIZER')

/**
 * Finalizes an ended Ad-Hoc conference SIPREC session:
 * 1. Assembles the mixed mono WAV and `.adhoc.json` track bundle.
 * 2. Discards the session and deletes temporary files if no audio was recorded or duration is below `minDurationSec`.
 * 3. Ensures a `calls` row exists, promotes it to `'adhoc'` with merged participants, and queues an AI processing job.
 *
 * @param {Object} callCtx - Active Ad-Hoc session state accumulated across SIPREC legs.
 * @param {string} callCtx.sessionKey - Unique Ad-Hoc session identifier.
 * @param {number|string|null} [callCtx.callRowId] - Existing `calls.id` created when the first leg arrived.
 * @param {string} callCtx.finalWavPath - Destination path for the mixed mono WAV file.
 * @param {Object} callCtx.metadata - Merged SIPREC XML participant and DN metadata.
 * @param {Date|string} callCtx.startedAt - Session start timestamp.
 * @param {string[]} [callCtx.recordedLegFiles=[]] - Temporary raw leg WAV file paths.
 * @param {Object} helpers
 * @param {Date|string} helpers.endedAt - Session end timestamp.
 * @param {number} helpers.durationSec - Wall-clock call duration in seconds.
 * @param {number} helpers.minDurationSec - Minimum required audio duration in seconds to retain the call.
 * @param {(wavPath: string) => Promise<number>} helpers.getWavDurationSec - Audio duration probe callback.
 * @param {(paths: string[]) => Promise<void>} helpers.cleanupFilesQuietly - Best-effort file deletion helper.
 * @returns {Promise<number|string|null>} Persisted `calls.id`, or `null` if discarded/failed.
 */
export async function finalizeAdHocSession(callCtx, { endedAt, durationSec, minDurationSec, getWavDurationSec, cleanupFilesQuietly }) {
  try {
    const bundle = await buildAdHocAudioBundle(callCtx)
    if (!bundle) {
      await cleanupFilesQuietly(callCtx.recordedLegFiles)
      await deleteDiscardedCall(callCtx.callRowId)
      log.info(`Empty ad-hoc SIPREC session without audio discarded: sessionKey=${callCtx.sessionKey}.`)
      return null
    }

    const wavDuration = await getWavDurationSec(callCtx.finalWavPath).catch(() => 0)
    if (minDurationSec > wavDuration) {
      await cleanupFilesQuietly([callCtx.finalWavPath, bundle.manifestPath])
      await deleteDiscardedCall(callCtx.callRowId)
      log.info(`Too short ad-hoc WAV (${wavDuration.toFixed(2)}s) discarded: sessionKey=${callCtx.sessionKey}.`)
      return null
    }

    const { metadata, sessionKey, finalWavPath, startedAt } = callCtx
    const callRowId =
      callCtx.callRowId ||
      (await createIncomingSiprecCall({
        sipCallId: sessionKey,
        metadata: { ...metadata, isAdHoc: true },
        cmsDetails: null,
        cmsParticipantsSnapshot: null,
        wavFilePath: finalWavPath,
        startedAt,
      }))

    await promoteCallToAdHoc(callRowId, metadata.participants, finalWavPath)
    await enqueueCallForAiProcessing(callRowId, endedAt, durationSec)
    log.info(`Ad-hoc conference callId=${callRowId} merged into a single WAV and queued for AI processing.`)
    return callRowId
  } catch (err) {
    log.error(`Error finalizing ad-hoc session sessionKey=${callCtx.sessionKey}:`, err)
    await cleanupFilesQuietly([callCtx.finalWavPath, ...callCtx.recordedLegFiles])
    await deleteDiscardedCall(callCtx.callRowId)
    return null
  }
}
