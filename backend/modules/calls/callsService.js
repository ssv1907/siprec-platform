// backend/modules/calls/callsService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Application service layer for querying paginated call lists,
 * assembling full single-call detail payloads (metadata, participants, transcript),
 * and resolving ACL-checked audio paths.
 */

import { selectAccessibleCallAudioPaths, selectAccessibleCallById, selectCallParticipants, selectCallTranscriptSegments } from './callDetailsQueries.js'
import { countFilteredCalls, selectFilteredCalls } from './callsListQueries.js'

/**
 * Executes parallel count and paginated row queries for calls matching `filters`.
 *
 * @param {Object} filters - Filter, pagination, sort, and ACL user options forwarded to query builders.
 * @returns {Promise<{ total: number, items: Object[] }>}
 */
export async function searchCalls(filters) {
  const [total, items] = await Promise.all([countFilteredCalls(filters), selectFilteredCalls(filters)])

  return { total, items }
}

/**
 * Loads full call details (metadata + `has_audio` flag, participants, and transcript segments)
 * for an ACL-accessible call, or returns `null` if not found/unauthorized.
 *
 * @param {Object} params
 * @param {string|number} params.callId - Call record ID.
 * @param {{ id: string|number, role: string }|null} [params.user=null] - Authenticated request user for ACL checks.
 * @returns {Promise<{ call: Object, participants: Object[], segments: Object[] }|null>}
 */
export async function getCallDetailsById({ callId, user }) {
  const call = await selectAccessibleCallById({ callId, user })
  if (!call) {
    return null
  }

  const [participants, segments] = await Promise.all([selectCallParticipants(callId), selectCallTranscriptSegments(callId)])

  return {
    call: {
      ...call,
      has_audio: Boolean(call.archive_mp3_path || call.work_wav_path),
    },
    participants,
    segments,
  }
}

/**
 * Resolves working WAV and archived audio file paths for an ACL-accessible call.
 *
 * @param {Object} params
 * @param {string|number} params.callId - Call record ID.
 * @param {{ id: string|number, role: string }|null} [params.user=null] - Authenticated request user for ACL checks.
 * @returns {Promise<{ id: string|number, work_wav_path: string|null, archive_mp3_path: string|null }|null>}
 */
export async function getCallAudioPaths({ callId, user }) {
  return selectAccessibleCallAudioPaths({ callId, user })
}
