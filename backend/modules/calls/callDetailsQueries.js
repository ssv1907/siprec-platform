// backend/modules/calls/callDetailsQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Database read queries for single-call inspection: call metadata with pipeline stage timings,
 * resolved speaker participants, ordered transcript segments, and ACL-checked audio file paths.
 */

import { query } from '../../core/db.js'
import { appendCallAccessCondition } from '../auth/accessQueries.js'

/**
 * Fetches full call details and current worker stage telemetry for `callId`,
 * enforcing `controller` row-level ACL visibility when applicable.
 *
 * @param {Object} params
 * @param {string|number} params.callId - Call record ID.
 * @param {{ id: string|number, role: string }|null} [params.user=null] - Authenticated request user for ACL filtering.
 * @returns {Promise<Object|null>} Call row joined with `processing_jobs` fields, or `null` if not found/inaccessible.
 */
export async function selectAccessibleCallById({ callId, user = null }) {
  /** @type {any[]} */
  const params = [callId]
  const conditions = ['c.id = $1']

  const aclCondition = appendCallAccessCondition(user, params, 'c')
  if (aclCondition) {
    conditions.push(aclCondition)
  }

  const res = await query(
    `
    SELECT
      c.id,
      c.siprec_session_id,
      c.cucm_call_id,
      c.cms_call_id,
      c.cms_space_uri,
      c.call_type,
      c.caller_dn,
      c.callee_dn,
      c.started_at,
      c.ended_at,
      c.duration_sec,
      c.audio_size_bytes,
      c.status,
      c.error_message,
      c.has_former_employee,
      c.detected_language,
      c.summary_markdown,
      c.protocol_json,
      c.work_wav_path,
      c.archive_mp3_path,
      pj.current_stage,
      pj.stage_started_at,
      pj.stage_timings_ms
    FROM calls c
    LEFT JOIN processing_jobs pj ON pj.call_id = c.id
    WHERE ${conditions.join(' AND ')}
    LIMIT 1
    `,
    params,
  )

  return res.rows.at(0) || null
}

/**
 * Fetches all speaker/line participants associated with a call, ordered by creation ID.
 *
 * @param {string|number} callId - Call record ID.
 * @returns {Promise<Object[]>}
 */
export async function selectCallParticipants(callId) {
  const res = await query(
    `
    SELECT
      cp.id,
      cp.employee_id,
      cp.channel_role,
      cp.speaker_label,
      cp.sip_aor,
      cp.device_name,
      cp.display_name,
      cp.is_former_employee,
      cp.identification_src,
      cp.similarity_score,
      cp.speech_duration_sec
    FROM call_participants cp
    WHERE cp.call_id = $1
    ORDER BY cp.id ASC
    `,
    [callId],
  )
  return res.rows
}

/**
 * Fetches ordered ASR transcript segments for a call joined with resolved speaker names and employee IDs.
 *
 * @param {string|number} callId - Call record ID.
 * @returns {Promise<Object[]>}
 */
export async function selectCallTranscriptSegments(callId) {
  const res = await query(
    `
    SELECT
      ts.id,
      ts.participant_id,
      ts.segment_index,
      ts.start_sec,
      ts.end_sec,
      ts.raw_asr_text,
      ts.edited_text,
      ts.avg_logprob,
      ts.is_overlap,
      ts.is_low_confidence,
      cp.display_name AS speaker_name,
      cp.employee_id
    FROM transcript_segments ts
    LEFT JOIN call_participants cp ON cp.id = ts.participant_id
    WHERE ts.call_id = $1
    ORDER BY ts.segment_index ASC
    `,
    [callId],
  )
  return res.rows
}

/**
 * Fetches only the working WAV and archive audio paths for an ACL-accessible call.
 *
 * @param {Object} params
 * @param {string|number} params.callId - Call record ID.
 * @param {{ id: string|number, role: string }|null} [params.user=null] - Authenticated request user for ACL filtering.
 * @returns {Promise<{ id: string|number, work_wav_path: string|null, archive_mp3_path: string|null }|null>}
 */
export async function selectAccessibleCallAudioPaths({ callId, user = null }) {
  /** @type {any[]} */
  const params = [callId]
  const conditions = ['c.id = $1']

  const aclCondition = appendCallAccessCondition(user, params, 'c')
  if (aclCondition) {
    conditions.push(aclCondition)
  }

  const res = await query(
    `
    SELECT c.id, c.work_wav_path, c.archive_mp3_path
    FROM calls c
    WHERE ${conditions.join(' AND ')}
    LIMIT 1
    `,
    params,
  )

  return res.rows.at(0) || null
}
