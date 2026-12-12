// backend/modules/siprec/siprecTrackRecorder.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Per-leg WAV track registration and Ad-Hoc conference participant sync.
 */

import { createLogger } from '../../core/logger.js'
import { promoteCallToAdHoc } from './siprecQueries.js'

const log = createLogger('SIPREC-REGISTRY')

/**
 * Appends a newly bridged FreeSWITCH WAV track with its relative start offset and owner metadata
 * to `callCtx`, and syncs new conference participants to PostgreSQL if the call row already exists.
 *
 * @param {any} callCtx - Active call context.
 * @param {Object} trackInfo
 * @param {string} trackInfo.legKey
 * @param {string} trackInfo.legLabel
 * @param {string} trackInfo.legWavPath
 * @param {Date} trackInfo.legStartedAt
 * @param {Object} trackInfo.metadata
 * @param {boolean} [trackInfo.isMirrorDuplicate=false]
 * @returns {void}
 */
export function registerLegTrack(callCtx, { legKey, legLabel, legWavPath, legStartedAt, metadata, isMirrorDuplicate = false }) {
  const offsetSec = Number(Math.max(0, (legStartedAt.getTime() - callCtx.startedAt.getTime()) / 1000).toFixed(3))
  const nearParticipant =
    metadata.participants.find(
      (p) =>
        !String(p.displayName || '')
          .toLowerCase()
          .includes('conference bridge') &&
        (p.channelRole === 'near_end' || p.deviceName),
    ) ||
    metadata.participants.find(
      (p) =>
        !String(p.displayName || '')
          .toLowerCase()
          .includes('conference bridge'),
    ) ||
    null

  callCtx.recordedLegFiles.push(legWavPath)
  callCtx.recordedTracks.push({
    legKey,
    legLabel,
    path: legWavPath,
    offsetSec,
    isMirrorDuplicate,
    ownerDn: nearParticipant?.dn || '',
    ownerDeviceName: nearParticipant?.deviceName || '',
    ownerDisplayName: nearParticipant?.displayName || '',
  })

  if ((callCtx.callType === 'adhoc' || callCtx.callType === 'conference') && callCtx.callRowId) {
    promoteCallToAdHoc(callCtx.callRowId, metadata.participants).catch((err) => {
      log.warn(`Error updating Ad-Hoc participants in DB (${callCtx.callRowId}):`, err.message)
    })
  }
}
