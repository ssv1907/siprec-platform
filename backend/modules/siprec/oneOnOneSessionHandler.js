// backend/modules/siprec/oneOnOneSessionHandler.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Post-call finalizer for point-to-point (`1on1`) and CMS conference SIPREC sessions.
 * Mixes recorded leg files via `mixOneOnOneLegFiles`, discards silent/too-short recordings,
 * enriches CMS calls with live REST API metadata/participants, and enqueues the call for AI processing.
 */

import { createLogger } from '../../core/logger.js'
import { fetchCallDetails, fetchCallParticipants } from '../../integrations/cms-api.js'
import { mixOneOnOneLegFiles } from './oneOnOneAudioMixer.js'
import { createIncomingSiprecCall, deleteDiscardedCall, enqueueCallForAiProcessing } from './siprecQueries.js'

const log = createLogger('1ON1-FINALIZER')

/**
 * Finalizes an ended `1on1` (or CMS) SIPREC session:
 * 1. Mixes near/far leg WAVs into `callCtx.finalWavPath`.
 * 2. Discards the session and deletes temporary files if no valid audio was recorded or duration is below `minDurationSec`.
 * 3. Fetches CMS call details and participants if `metadata.sourceSystem === 'cms'`.
 * 4. Persists the `calls` row (if not already created) and enqueues an AI worker job.
 *
 * @param {Object} callCtx - Active SIPREC call session context.
 * @param {string} callCtx.sessionKey - Unique session correlation key.
 * @param {number|string|null} [callCtx.callRowId] - Existing `calls.id` created on initial leg arrival.
 * @param {string} callCtx.finalWavPath - Destination path for the mixed WAV file.
 * @param {Object} callCtx.metadata - Parsed SIPREC XML metadata (`sourceSystem`, `cmsCallId`, `participants`, etc.).
 * @param {Date|string} callCtx.startedAt - Call start timestamp.
 * @param {string[]} [callCtx.recordedLegFiles=[]] - Temporary raw leg WAV paths recorded by FreeSWITCH.
 * @param {Object[]} [callCtx.recordedTracks=[]] - Track descriptors including `isMirrorDuplicate` flags.
 * @param {Object} helpers
 * @param {Date|string} helpers.endedAt - Call end timestamp.
 * @param {number} helpers.durationSec - Wall-clock call duration in seconds.
 * @param {number} helpers.minDurationSec - Minimum required audio duration in seconds to retain the call.
 * @param {(wavPath: string) => Promise<number>} helpers.getWavDurationSec - Audio duration probe callback.
 * @param {(paths: string[]) => Promise<void>} helpers.cleanupFilesQuietly - Best-effort file deletion helper.
 * @returns {Promise<number|string|null>} Persisted `calls.id`, or `null` if discarded/failed.
 */
export async function finalizeOneOnOneSession(callCtx, { endedAt, durationSec, minDurationSec, getWavDurationSec, cleanupFilesQuietly }) {
  try {
    const mixedOk = await mixOneOnOneLegFiles(callCtx.recordedLegFiles, callCtx.finalWavPath, callCtx.recordedTracks)
    if (!mixedOk) {
      await cleanupFilesQuietly(callCtx.recordedLegFiles)
      await deleteDiscardedCall(callCtx.callRowId)
      log.info(`Empty 1on1 SIPREC session without audio discarded: sessionKey=${callCtx.sessionKey}.`)
      return null
    }

    const wavDuration = await getWavDurationSec(callCtx.finalWavPath).catch(() => 0)
    if (minDurationSec > wavDuration) {
      await cleanupFilesQuietly([callCtx.finalWavPath])
      await deleteDiscardedCall(callCtx.callRowId)
      log.info(`Too short 1on1 WAV (${wavDuration.toFixed(2)}s) discarded: sessionKey=${callCtx.sessionKey}.`)
      return null
    }

    let cmsDetails = null
    let cmsParticipantsSnapshot = null
    const { metadata, sessionKey, finalWavPath, startedAt } = callCtx

    // Enrich Cisco Meeting Server calls with live participant and space metadata via CMS REST API
    if (metadata.sourceSystem === 'cms' && metadata.cmsCallId) {
      try {
        const [details, participants] = await Promise.all([fetchCallDetails(metadata.cmsCallId), fetchCallParticipants(metadata.cmsCallId)])
        cmsDetails = details
        cmsParticipantsSnapshot = participants.items
      } catch (err) {
        log.warn(`Error fetching CMS call metadata (${metadata.cmsCallId}):`, err.message)
      }
    }

    const callRowId =
      callCtx.callRowId ||
      (await createIncomingSiprecCall({
        sipCallId: sessionKey,
        metadata,
        cmsDetails,
        cmsParticipantsSnapshot,
        wavFilePath: finalWavPath,
        startedAt,
      }))

    await enqueueCallForAiProcessing(callRowId, endedAt, durationSec)
    log.info(`1-on-1 call callId=${callRowId} converted to stereo WAV (${durationSec}s) and queued for AI worker.`)
    return callRowId
  } catch (err) {
    log.error(`Error finalizing 1-on-1 sessionKey=${callCtx.sessionKey}:`, err)
    await cleanupFilesQuietly([callCtx.finalWavPath, ...callCtx.recordedLegFiles])
    await deleteDiscardedCall(callCtx.callRowId)
    return null
  }
}
