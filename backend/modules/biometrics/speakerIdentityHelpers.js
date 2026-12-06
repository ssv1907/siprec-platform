// backend/modules/biometrics/speakerIdentityHelpers.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Pure helper functions and quality gates for speaker identity resolution
 * and Rolling Enrollment eligibility checks during call diarization.
 */

/** Minimum audio/speech quality thresholds required to accept a sample into Rolling Enrollment. */
export const ENROLLMENT_GATES = Object.freeze({
  minCleanDurationSec: 6.0,
  minIntraConsistency: 0.75,
  minWindows: 2,
})

/**
 * Formats a human-readable hint identifying the phone/line owner from SIPREC participant metadata
 * (e.g., `'with phone Ivan Petrov (1024)'`).
 *
 * @param {{ employee_full_name?: string|null, display_name?: string|null, dn?: string|null }|null|undefined} participant
 * @returns {string}
 */
export function formatLineOwnerHint(participant) {
  if (!participant) return ''
  const ownerName = participant.employee_full_name || participant.display_name || ''
  const dn = participant.dn || ''
  if (ownerName && dn && !ownerName.includes(dn)) {
    return `with phone ${ownerName} (${dn})`
  }
  if (ownerName) {
    return `with phone ${ownerName}`
  }
  if (dn) {
    return `with phone ${dn}`
  }
  return ''
}

/**
 * Serializes ambiguous biometric match candidates into a compact diagnostic label
 * (e.g., `'candidates:Ivan Petrov (92%), Petr Ivanov (90%)'`).
 *
 * @param {Array<{ fullName: string, similarity: number }>} candidates
 * @returns {string}
 */
export function formatAmbiguousHint(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return ''
  const list = candidates.map((c) => `${c.fullName} (${Math.round(c.similarity * 100)}%)`).join(', ')
  return `candidates:${list}`
}

/**
 * Evaluates whether a speaker's extracted voice sample passes all channel, DB-binding,
 * lifecycle, and acoustic quality gates for Rolling Enrollment.
 *
 * @param {{ embedding?: number[]|null, cleanDurationSec?: number, intraConsistency?: number, windowsUsed?: number }|null} callResult
 * @param {{
 *   channelRole: string,
 *   allowEnrollment: boolean,
 *   employeeId: number|string|null,
 *   hasConfirmedDbBinding: boolean,
 *   isInactiveEmployee: boolean,
 *   enrollmentStatus: string
 * }} callMeta
 * @returns {{ ok: boolean, reason: string|null }}
 */
export function canEnroll(callResult, callMeta) {
  if (callMeta.channelRole !== 'near_end') return { ok: false, reason: 'far_end_or_mixed' }
  if (!callMeta.allowEnrollment) return { ok: false, reason: 'enrollment_disabled_for_channel' }
  if (!callMeta.employeeId) return { ok: false, reason: 'no_employee_binding' }
  if (!callMeta.hasConfirmedDbBinding) return { ok: false, reason: 'no_db_dn_binding' }
  if (callMeta.isInactiveEmployee) return { ok: false, reason: 'inactive_employee' }
  if (callMeta.enrollmentStatus !== 'enrolling') return { ok: false, reason: 'status_not_enrolling' }
  if (!callResult || !callResult.embedding) return { ok: false, reason: 'no_embedding' }
  if (ENROLLMENT_GATES.minCleanDurationSec > Number(callResult.cleanDurationSec || 0)) {
    return { ok: false, reason: 'too_short_clean_speech' }
  }
  if (ENROLLMENT_GATES.minIntraConsistency > Number(callResult.intraConsistency || 0)) {
    return { ok: false, reason: 'inconsistent_windows' }
  }
  if (ENROLLMENT_GATES.minWindows > Number(callResult.windowsUsed || 0)) {
    return { ok: false, reason: 'too_few_windows' }
  }
  return { ok: true, reason: null }
}

/**
 * Constructs a baseline speaker identity record from SIPREC XML / DB participant metadata
 * prior to voice biometric identification or override.
 *
 * @param {Object|null} participant - Matched `call_participants` DB row, if any.
 * @param {number} totalSec - Total detected speech duration in seconds for this diarized speaker.
 * @param {number} spkIdx - Zero-based diarization speaker index.
 * @param {string} fallbackLineLabel - Fallback DN or channel label when `participant` is absent.
 * @param {{ value: number }} unknownCounterRef - Mutable counter incremented for unattributed conference speakers.
 * @returns {{
 *   participantId: number|string|null,
 *   employeeId: number|string|null,
 *   fullName: string,
 *   isFormerEmployee: boolean,
 *   identificationSrc: string,
 *   similarity: number|null,
 *   speechDurationSec: number,
 *   metaLabel: string|null
 * }}
 */
export function buildBaselineIdentity(participant, totalSec, spkIdx, fallbackLineLabel, unknownCounterRef) {
  if (participant && participant.employee_id) {
    const resolvedName = participant.employee_full_name || participant.display_name || `Employee ${participant.dn || ''}`.trim()
    return {
      participantId: participant.id,
      employeeId: participant.employee_id,
      fullName: resolvedName,
      isFormerEmployee: participant.employee_is_active === false,
      identificationSrc: participant.identification_src || 'siprec_xml',
      similarity: null,
      speechDurationSec: totalSec,
      metaLabel: null,
    }
  }

  if (participant) {
    const extName = participant.display_name || (participant.dn ? `Subscriber ${participant.dn}` : fallbackLineLabel || `Participant ${spkIdx + 1}`)
    return {
      participantId: participant.id,
      employeeId: null,
      fullName: extName,
      isFormerEmployee: false,
      identificationSrc: participant.identification_src || 'siprec_xml',
      similarity: null,
      speechDurationSec: totalSec,
      metaLabel: null,
    }
  }

  unknownCounterRef.value += 1
  const baseLine = fallbackLineLabel || ''
  const fallbackName = baseLine ? `Participant ${unknownCounterRef.value} (${baseLine})` : `Conference Participant ${unknownCounterRef.value}`
  return {
    participantId: null,
    employeeId: null,
    fullName: fallbackName,
    isFormerEmployee: false,
    identificationSrc: 'unknown',
    similarity: null,
    speechDurationSec: totalSec,
    metaLabel: null,
  }
}
