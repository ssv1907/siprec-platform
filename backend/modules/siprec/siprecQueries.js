// backend/modules/siprec/siprecQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Transactional PostgreSQL persistence for SIPREC call lifecycle events:
 * creating active call and participant rows on `INVITE`, promoting escalated `1on1` calls
 * to `'adhoc'` conferences, enqueueing AI worker jobs on `BYE`, and cleaning up discarded calls.
 */

import { query, withTransaction } from '../../core/db.js'
import { extractDnFromUri, matchEmployeeInTx } from './siprecParticipantMatcher.js'

/**
 * Persists a newly established SIPREC call (`status = 'recording'`) and resolves its initial
 * XML and optional CMS REST participants against internal `employees` inside a transaction.
 *
 * @param {Object} params
 * @param {string} params.sipCallId - SIP `Call-ID` or derived session key.
 * @param {Object} params.metadata - Normalized metadata returned by `parseSiprecInvite`.
 * @param {{ coSpace?: string }|null} [params.cmsDetails] - Optional CMS call details object.
 * @param {Array<{ originalUri?: string, uri?: string, name?: string }>|null} [params.cmsParticipantsSnapshot] - Optional CMS roster items.
 * @param {string} params.wavFilePath - Working WAV path where FreeSWITCH writes audio.
 * @param {Date|string} params.startedAt - Call start timestamp.
 * @returns {Promise<number>} Primary key `id` of the created `calls` record.
 */
export async function createIncomingSiprecCall({ sipCallId, metadata, cmsDetails, cmsParticipantsSnapshot, wavFilePath, startedAt }) {
  return withTransaction(async (client) => {
    const isAdHoc = Boolean(metadata.isAdHoc)
    const isCmsConference = !isAdHoc && (Boolean(metadata.isConference) || metadata.sourceSystem === 'cms' || metadata.participants.length > 2)
    const callType = isAdHoc ? 'adhoc' : isCmsConference ? 'conference' : '1on1'
    const siprecSessionId = (metadata.sessionId || sipCallId || `siprec-${Date.now()}`).slice(0, 128)
    const cucmCallId = metadata.sourceSystem === 'cucm' ? metadata.callCorrelator || sipCallId || null : null
    const cmsCallId = metadata.cmsCallId || null
    const cmsSpaceUri = cmsDetails?.coSpace || metadata.cmsSpaceUri || null

    const visibleParticipants = metadata.participants.filter(
      (p) =>
        !String(p.displayName || '')
          .toLowerCase()
          .includes('conference bridge'),
    )
    const p0 = visibleParticipants.at(0)
    const p1 = visibleParticipants.at(1)

    const callInsert = await client.query(
      `
      INSERT INTO calls (
        siprec_session_id,
        cucm_call_id,
        cms_call_id,
        cms_space_uri,
        call_type,
        caller_dn,
        callee_dn,
        started_at,
        status,
        has_former_employee,
        work_wav_path
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'recording', FALSE, $9)
      ON CONFLICT (siprec_session_id) DO UPDATE
        SET siprec_session_id = LEFT(EXCLUDED.siprec_session_id, 110) || '_' || EXTRACT(EPOCH FROM NOW())::bigint::text
      RETURNING id
      `,
      [siprecSessionId, cucmCallId, cmsCallId, cmsSpaceUri, callType, p0?.dn || null, p1?.dn || null, startedAt, wavFilePath],
    )

    const callId = callInsert.rows.at(0).id
    const alreadyHasParticipants = await client.query(`SELECT 1 FROM call_participants WHERE call_id = $1 LIMIT 1`, [callId])
    if ((alreadyHasParticipants.rowCount ?? 0) > 0) {
      return callId
    }
    let hasFormerEmployee = false

    for (const [idx, p] of visibleParticipants.entries()) {
      const matchedEmp = await matchEmployeeInTx(client, {
        deviceName: p.deviceName,
        dn: p.dn,
        uri: p.aor,
      })

      const isFormer = Boolean(matchedEmp && !matchedEmp.is_active)
      if (isFormer) {
        hasFormerEmployee = true
      }

      const channelRole = isAdHoc || isCmsConference ? 'mixed' : idx === 0 ? 'near_end' : 'far_end'
      const speakerLabel = `speaker_${idx}`
      const displayName = matchedEmp?.full_name || p.displayName || p.dn || `Participant ${idx + 1}`
      const identificationSrc = matchedEmp ? 'siprec_xml' : 'unknown'

      await client.query(
        `
        INSERT INTO call_participants (
          call_id,
          employee_id,
          channel_role,
          speaker_label,
          sip_aor,
          device_name,
          display_name,
          is_former_employee,
          identification_src
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [callId, matchedEmp?.id || null, channelRole, speakerLabel, p.aor || null, p.deviceName || null, displayName, isFormer, identificationSrc],
      )
    }

    if (Array.isArray(cmsParticipantsSnapshot) && cmsParticipantsSnapshot.length > 0) {
      const baseIdx = visibleParticipants.length
      for (const [i, cp] of cmsParticipantsSnapshot.entries()) {
        const rawUri = cp.originalUri || cp.uri || ''
        const dn = extractDnFromUri(rawUri)
        const matchedEmp = await matchEmployeeInTx(client, { deviceName: '', dn, uri: rawUri })

        const isFormer = Boolean(matchedEmp && !matchedEmp.is_active)
        if (isFormer) {
          hasFormerEmployee = true
        }

        await client.query(
          `
          INSERT INTO call_participants (
            call_id,
            employee_id,
            channel_role,
            speaker_label,
            sip_aor,
            display_name,
            is_former_employee,
            identification_src
          )
          VALUES ($1, $2, 'mixed', $3, $4, $5, $6, 'cms_api')
          `,
          [callId, matchedEmp?.id || null, `cms_participant_${baseIdx + i}`, rawUri || null, matchedEmp?.full_name || cp.name || dn || `CMS Participant ${i + 1}`, isFormer],
        )
      }
    }

    if (hasFormerEmployee) {
      await client.query(`UPDATE calls SET has_former_employee = TRUE WHERE id = $1`, [callId])
    }

    return callId
  })
}

/**
 * Promotes an active `'1on1'` call record to `'adhoc'` and ensures `work_wav_path`
 * and any newly joined conference participants are persisted.
 *
 * @param {string|number} callId - Existing `calls.id`.
 * @param {Array<Object>} [newParticipants=[]] - Participants collected across Ad-Hoc legs.
 * @param {string|null} [wavFilePath=null] - Mixed mono WAV path to persist if `work_wav_path` is empty.
 * @returns {Promise<void>}
 */
export async function promoteCallToAdHoc(callId, newParticipants = [], wavFilePath = null) {
  if (!callId) return
  await withTransaction(async (client) => {
    const bridgePart = newParticipants.find((p) => p.channelRole === 'far_end' && p.deviceName)
    const mediaResourceLabel = bridgePart?.deviceName ? (bridgePart.dn ? `${bridgePart.deviceName} (${bridgePart.dn})` : bridgePart.deviceName) : null
    await client.query(
      `UPDATE calls
       SET call_type     = CASE WHEN call_type = '1on1' THEN 'adhoc' ELSE call_type END,
           cms_space_uri = COALESCE(NULLIF(cms_space_uri, ''), $2),
           work_wav_path = COALESCE(NULLIF(work_wav_path, ''), $3)
       WHERE id = $1`,
      [callId, mediaResourceLabel, wavFilePath],
    )

    const existingRes = await client.query(`SELECT sip_aor, device_name FROM call_participants WHERE call_id = $1`, [callId])
    const existingKeys = new Set(existingRes.rows.map((r) => `${r.sip_aor || ''}::${r.device_name || ''}`))

    for (const p of newParticipants) {
      if (
        String(p.displayName || '')
          .toLowerCase()
          .includes('conference bridge')
      )
        continue
      const key = `${p.aor || ''}::${p.deviceName || ''}`
      if (existingKeys.has(key)) continue
      existingKeys.add(key)

      const matchedEmp = await matchEmployeeInTx(client, {
        deviceName: p.deviceName,
        dn: p.dn,
        uri: p.aor,
      })

      const displayName = matchedEmp?.full_name || p.displayName || p.dn || 'Conference participant'
      const identificationSrc = matchedEmp ? 'siprec_xml' : 'unknown'

      await client.query(
        `
        INSERT INTO call_participants (
          call_id,
          employee_id,
          channel_role,
          speaker_label,
          sip_aor,
          device_name,
          display_name,
          is_former_employee,
          identification_src
        )
        VALUES ($1, $2, 'mixed', $3, $4, $5, $6, $7, $8)
        `,
        [callId, matchedEmp?.id || null, `adhoc_leg_${existingKeys.size}`, p.aor || null, p.deviceName || null, displayName, Boolean(matchedEmp && !matchedEmp.is_active), identificationSrc],
      )
    }
  })
}

/**
 * Transitions a finished call to `'queued'` with final timestamps/duration and upserts
 * a `'pending'` job in `processing_jobs` starting at the `'diarization'` stage.
 *
 * @param {string|number} callId - Call record ID.
 * @param {Date|string} endedAt - Call end timestamp.
 * @param {number} durationSec - Call duration in seconds.
 * @returns {Promise<void>}
 */
export async function enqueueCallForAiProcessing(callId, endedAt, durationSec) {
  return withTransaction(async (client) => {
    await client.query(
      `
      UPDATE calls
      SET status       = 'queued',
          ended_at     = $1,
          duration_sec = $2
      WHERE id = $3
      `,
      [endedAt, durationSec, callId],
    )

    await client.query(
      `
      INSERT INTO processing_jobs (call_id, status, current_stage)
      VALUES ($1, 'pending', 'diarization')
      ON CONFLICT (call_id) DO UPDATE
        SET status        = 'pending',
            attempts      = 0,
            locked_at     = NULL,
            last_error    = NULL,
            current_stage = 'diarization'
      `,
      [callId],
    )
  })
}

/**
 * Marks a call record as `'failed'` with a diagnostic error message.
 *
 * @param {string|number} callId - Call record ID.
 * @param {string} errorMessage - Failure description.
 * @returns {Promise<void>}
 */
export async function markCallFailed(callId, errorMessage) {
  await query(
    `
    UPDATE calls
    SET status        = 'failed',
        error_message = $1
    WHERE id = $2
    `,
    [String(errorMessage || 'Unknown error'), callId],
  )
}

/**
 * Deletes an active `'recording'` call row when its session is discarded (e.g., silent or too short).
 *
 * @param {string|number|null|undefined} callId - Call record ID.
 * @returns {Promise<void>}
 */
export async function deleteDiscardedCall(callId) {
  if (!callId) return
  await query(`DELETE FROM calls WHERE id = $1 AND status = 'recording'`, [callId])
}
