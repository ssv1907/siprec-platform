// backend/modules/employees/employeeEnrollmentQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Database queries for managing employee voice enrollment states
 * and per-endpoint CUCM recording override snapshots (`employee_endpoints` and `employees`).
 */

import { query } from '../../core/db.js'

/**
 * Fetches core identity and enrollment progress fields for a single employee.
 *
 * @param {string|number} employeeId - Employee record ID.
 * @returns {Promise<Object|null>}
 */
export async function selectEmployeeById(employeeId) {
  const res = await query(
    `
    SELECT id, cucm_userid, full_name, is_active, enrollment_status, is_shadow_enroll, enrolled_calls_cnt, clean_speech_sec
    FROM employees
    WHERE id = $1
    LIMIT 1
    `,
    [employeeId],
  )
  return res.rows.at(0) || null
}

/**
 * Fetches all active phone/softphone endpoints for `employeeId`, including both current
 * and original pre-override CUCM recording parameters.
 *
 * @param {string|number} employeeId - Employee record ID.
 * @returns {Promise<Object[]>}
 */
export async function selectActiveEmployeeEndpoints(employeeId) {
  const res = await query(
    `
    SELECT
      id,
      device_name,
      dn,
      line_index,
      rec_flag,
      rec_profile_uuid,
      rec_profile_name,
      rec_media_source,
      original_rec_flag,
      original_rec_profile_uuid,
      original_rec_media_source,
      is_rec_overridden,
      last_sync_error
    FROM employee_endpoints
    WHERE employee_id = $1 AND is_active = TRUE
    ORDER BY id ASC
    `,
    [employeeId],
  )
  return res.rows
}

/**
 * Fetches endpoints whose CUCM recording settings were temporarily overridden by the platform (`is_rec_overridden = TRUE`).
 *
 * @param {string|number} employeeId - Employee record ID.
 * @returns {Promise<Object[]>}
 */
export async function selectOverriddenEmployeeEndpoints(employeeId) {
  const res = await query(
    `
    SELECT
      id,
      device_name,
      dn,
      line_index,
      rec_flag,
      rec_profile_uuid,
      rec_profile_name,
      rec_media_source,
      original_rec_flag,
      original_rec_profile_uuid,
      original_rec_media_source
    FROM employee_endpoints
    WHERE employee_id = $1 AND is_rec_overridden = TRUE
    ORDER BY id ASC
    `,
    [employeeId],
  )
  return res.rows
}

/**
 * Persists the updated recording configuration on an endpoint after a successful CUCM AXL write
 * and clears `last_sync_error`.
 *
 * @param {string|number} endpointId - `employee_endpoints.id`.
 * @param {Object} state
 * @param {boolean} state.isOverridden - Whether the endpoint is currently under a platform recording override.
 * @param {number} state.recFlag - Active CUCM recording flag (`0`, `1`, or `2`).
 * @param {string|null} state.recProfileUuid - Active CUCM recording profile UUID.
 * @param {string|null} state.recProfileName - Active CUCM recording profile display name.
 * @param {number} state.recMediaSource - Active CUCM recording media source (`1` or `2`).
 * @returns {Promise<void>}
 */
export async function saveEndpointRecordingState(endpointId, { isOverridden, recFlag, recProfileUuid, recProfileName, recMediaSource }) {
  await query(
    `
    UPDATE employee_endpoints
    SET is_rec_overridden = $1,
        rec_flag          = $2,
        rec_profile_uuid  = $3,
        rec_profile_name  = $4,
        rec_media_source  = $5,
        last_sync_error   = NULL
    WHERE id = $6
    `,
    [isOverridden, recFlag, recProfileUuid, recProfileName, recMediaSource, endpointId],
  )
}

/**
 * Records a truncated AXL synchronization error message on `endpointId`.
 *
 * @param {string|number} endpointId - `employee_endpoints.id`.
 * @param {string} errorMessage - Error description (truncated to 1,000 characters).
 * @returns {Promise<void>}
 */
export async function recordEndpointSyncError(endpointId, errorMessage) {
  await query(
    `
    UPDATE employee_endpoints
    SET last_sync_error = $1
    WHERE id = $2
    `,
    [String(errorMessage || 'AXL Error').slice(0, 1000), endpointId],
  )
}

/**
 * Transitions an employee into `'enrolling'` status and sets their `is_shadow_enroll` flag.
 *
 * @param {string|number} employeeId - Employee record ID.
 * @param {Object} [options={}]
 * @param {boolean} [options.shadowMode=true] - If `true`, keeps CUCM baseline identity visible until enrollment completes.
 * @returns {Promise<void>}
 */
export async function markEmployeeEnrolling(employeeId, { shadowMode = true } = {}) {
  await query(
    `
    UPDATE employees
    SET enrollment_status = 'enrolling',
        is_shadow_enroll  = $2
    WHERE id = $1
    `,
    [employeeId, Boolean(shadowMode)],
  )
}

/**
 * Restores an employee's `enrollment_status` after enrollment cancellation or override rollback
 * (`'permanent'` if `is_permanent_rec`, `'enrolled'` if a completed voiceprint exists, otherwise `'pending'`)
 * and clears `is_shadow_enroll`.
 *
 * @param {string|number} employeeId - Employee record ID.
 * @returns {Promise<void>}
 */
export async function restoreEmployeeEnrollmentStatus(employeeId) {
  await query(
    `
    UPDATE employees e
    SET enrollment_status = CASE
          WHEN e.is_permanent_rec = TRUE THEN 'permanent'
          WHEN EXISTS (
            SELECT 1
            FROM voiceprints vp
            WHERE vp.employee_id = e.id
              AND vp.is_draft = FALSE
              AND vp.quality_score > 0
          ) THEN 'enrolled'
          ELSE 'pending'
        END,
        is_shadow_enroll = FALSE
    WHERE e.id = $1
    `,
    [employeeId],
  )
}
