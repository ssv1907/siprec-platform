// backend/modules/settings/platformSettingsQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Database queries for key-value JSONB platform settings (`platform_settings`)
 * and candidate selection for automated Rolling Enrollment scheduling.
 */

import { query } from '../../core/db.js'

/**
 * Reads a JSONB configuration value from `platform_settings` by key.
 *
 * @param {string} settingKey - Unique setting key.
 * @returns {Promise<any|null>} Parsed JSONB value, or `null` if not found.
 */
export async function selectPlatformSetting(settingKey) {
  const res = await query(`SELECT value FROM platform_settings WHERE key = $1 LIMIT 1`, [settingKey])
  return res.rows.at(0)?.value || null
}

/**
 * Inserts or updates a JSONB setting in `platform_settings`.
 *
 * @param {string} settingKey - Unique setting key.
 * @param {any} settingValue - JSON-serializable setting payload.
 * @param {string|number|null} [updatedBy=null] - ID of the user modifying the setting.
 * @returns {Promise<any>} Persisted JSONB value.
 */
export async function upsertPlatformSetting(settingKey, settingValue, updatedBy = null) {
  const res = await query(
    `
    INSERT INTO platform_settings (key, value, updated_by)
    VALUES ($1, $2::jsonb, $3)
    ON CONFLICT (key) DO UPDATE
      SET value      = EXCLUDED.value,
          updated_by = EXCLUDED.updated_by
    RETURNING value
    `,
    [settingKey, JSON.stringify(settingValue), updatedBy],
  )
  return res.rows.at(0)?.value || settingValue
}

/**
 * Counts active employees currently in `'enrolling'` status (used to enforce concurrency caps).
 *
 * @returns {Promise<number>}
 */
export async function countCurrentlyEnrollingEmployees() {
  const res = await query(`SELECT COUNT(*)::int AS cnt FROM employees WHERE is_active = TRUE AND enrollment_status = 'enrolling'`)
  return res.rows.at(0)?.cnt ?? 0
}

/**
 * Selects active `'pending'` employees eligible for automated Rolling Enrollment.
 * Excludes employees who already have an active endpoint recording to a different CUCM recording profile
 * so third-party/compliance recording setups are never overwritten.
 *
 * @param {Object} [options={}]
 * @param {string[]} [options.targetDepartments=[]] - Optional department whitelist filter.
 * @param {string} [options.recordingProfileUuid=''] - Platform CUCM recording profile UUID (braces optional).
 * @param {number} [options.limit=5] - Maximum number of candidates to return.
 * @returns {Promise<Array<{ id: number, full_name: string, cucm_userid: string, department: string|null }>>}
 */
export async function selectAutoEnrollCandidates({ targetDepartments = [], recordingProfileUuid = '', limit = 5 } = {}) {
  const cleanProfileUuid = String(recordingProfileUuid || '')
    .trim()
    .replace(/^\{|\}$/g, '')
    .toLowerCase()

  /** @type {any[]} */
  const params = new Array()
  params.push(cleanProfileUuid)
  const conditions = [
    `e.is_active = TRUE`,
    `e.enrollment_status = 'pending'`,
    `EXISTS (SELECT 1 FROM employee_endpoints ep WHERE ep.employee_id = e.id AND ep.is_active = TRUE)`,
    // Skip employees whose endpoints are already bound to a different CUCM recording profile
    `NOT EXISTS (
      SELECT 1
      FROM employee_endpoints ep
      WHERE ep.employee_id = e.id
        AND ep.is_active = TRUE
        AND COALESCE(ep.rec_flag, 0) IN (1, 2)
        AND NULLIF(REPLACE(REPLACE(LOWER(COALESCE(ep.rec_profile_uuid, '')), '{', ''), '}', ''), '') IS NOT NULL
        AND REPLACE(REPLACE(LOWER(COALESCE(ep.rec_profile_uuid, '')), '{', ''), '}', '') <> $1
    )`,
  ]

  if (Array.isArray(targetDepartments) && targetDepartments.length > 0) {
    params.push(targetDepartments)
    conditions.push(`e.department = ANY($${params.length}::text[])`)
  }

  params.push(limit)
  const limitIdx = params.length

  const res = await query(
    `
    SELECT e.id, e.full_name, e.cucm_userid, e.department
    FROM employees e
    WHERE ${conditions.join(' AND ')}
    ORDER BY e.id ASC
    LIMIT $${limitIdx}
    `,
    params,
  )

  return res.rows
}
