// backend/modules/employees/employeesDirectoryQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Parameterized PostgreSQL queries for the employee directory:
 * paginated listing with aggregated endpoint JSON, voiceprint quality metadata,
 * row-level `controller` ACL filtering, recording profile usage counts, and active departments.
 */

import { query } from '../../core/db.js'
import { appendEmployeeAccessCondition } from '../auth/accessQueries.js'

/** @type {Record<string, string>} */
const EMPLOYEE_SORT_COLUMNS = Object.freeze({
  fullName: 'e.full_name',
  department: 'e.department',
  enrollmentStatus: 'e.enrollment_status',
  cleanSpeechSec: 'e.clean_speech_sec',
  enrolledCallsCnt: 'e.enrolled_calls_cnt',
  qualityScore: 'vp.quality_score',
  recordingStatus: 'COALESCE(MAX(ep.rec_flag), 0)',
  recordingProfile: "COALESCE(MIN(NULLIF(ep.rec_profile_name, '')), '')",
})

/** Maps UI sort keys to whitelisted SQL expressions to prevent SQL injection. */
function resolveEmployeeOrderBy(sortBy = 'fullName', sortDir = 'asc') {
  const column = EMPLOYEE_SORT_COLUMNS[sortBy] || EMPLOYEE_SORT_COLUMNS.fullName
  const direction = String(sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'
  return `ORDER BY ${column} ${direction} NULLS LAST, e.full_name ASC, e.id ASC`
}

/** Builds a parameterized `WHERE` clause and bind array from employee directory filter criteria. */
function buildEmployeesWhereClause({ user = null, search = '', statusFilter = '', recFilter = '', includeInactive = false } = {}) {
  /** @type {string[]} */
  const conditions = []
  /** @type {any[]} */
  const params = []

  const aclCondition = appendEmployeeAccessCondition(user, params, 'e')
  if (aclCondition) {
    conditions.push(aclCondition)
  }

  if (!includeInactive) {
    conditions.push(`e.is_active = TRUE`)
  }

  if (statusFilter) {
    params.push(statusFilter)
    conditions.push(`e.enrollment_status = $${params.length}`)
  }

  if (recFilter === 'on') {
    conditions.push(`EXISTS (SELECT 1 FROM employee_endpoints ep_rec WHERE ep_rec.employee_id = e.id AND ep_rec.is_active = TRUE AND ep_rec.rec_flag IN (1, 2))`)
  } else if (recFilter === 'off') {
    conditions.push(`NOT EXISTS (SELECT 1 FROM employee_endpoints ep_rec WHERE ep_rec.employee_id = e.id AND ep_rec.is_active = TRUE AND ep_rec.rec_flag IN (1, 2))`)
  }

  if (search) {
    params.push(`%${search}%`)
    const idx = params.length
    conditions.push(`
      (
        e.full_name ILIKE $${idx}
        OR e.cucm_userid ILIKE $${idx}
        OR COALESCE(e.department, '') ILIKE $${idx}
        OR EXISTS (
          SELECT 1
          FROM employee_endpoints ep2
          WHERE ep2.employee_id = e.id
            AND (ep2.dn ILIKE $${idx} OR ep2.device_name ILIKE $${idx} OR COALESCE(ep2.rec_profile_name, '') ILIKE $${idx})
        )
      )
    `)
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { whereClause, params }
}

/**
 * Counts total employees matching `filters` (including row-level ACL restrictions).
 *
 * @param {Object} [filters={}] - Filter options (`user`, `search`, `statusFilter`, `recFilter`, `includeInactive`).
 * @returns {Promise<number>}
 */
export async function countFilteredEmployees(filters = {}) {
  const { whereClause, params } = buildEmployeesWhereClause(filters)
  const result = await query(`SELECT COUNT(*)::int AS total FROM employees e ${whereClause}`, params)
  return result.rows.at(0)?.total ?? 0
}

/**
 * Fetches a paginated, sorted list of employees joined with voiceprint quality metadata
 * and an aggregated JSON array of active `employee_endpoints`.
 *
 * @param {Object} [filters={}]
 * @param {{ id: string|number, role: string }|null} [filters.user=null] - Authenticated user for ACL filtering.
 * @param {string} [filters.search=''] - Substring search across name, CUCM ID, department, DN, device, or profile.
 * @param {string} [filters.statusFilter=''] - Filter by `enrollment_status`.
 * @param {'on'|'off'|''} [filters.recFilter=''] - Filter by whether any active line has recording enabled (`rec_flag IN (1, 2)`).
 * @param {boolean} [filters.includeInactive=false] - Whether to include deactivated employees.
 * @param {string} [filters.sortBy='fullName'] - Whitelisted sort key.
 * @param {'asc'|'desc'} [filters.sortDir='asc'] - Sort direction.
 * @param {number} [filters.limit=30] - Page size.
 * @param {number} [filters.offset=0] - Pagination offset.
 * @returns {Promise<Object[]>}
 */
export async function selectEmployeesWithEndpoints(filters = {}) {
  const { sortBy = 'fullName', sortDir = 'asc', limit = 30, offset = 0 } = filters
  const { whereClause, params } = buildEmployeesWhereClause(filters)
  const orderByClause = resolveEmployeeOrderBy(sortBy, sortDir)

  params.push(limit)
  const limitIdx = params.length
  params.push(offset)
  const offsetIdx = params.length

  const result = await query(
    `
    SELECT
      e.id,
      e.cucm_userid,
      e.full_name,
      e.department,
      e.email,
      e.is_active,
      e.deactivated_at,
      e.is_permanent_rec,
      e.is_shadow_enroll,
      e.enrollment_status,
      e.enrolled_calls_cnt,
      e.clean_speech_sec,
      COALESCE(vp.quality_score, 0) AS quality_score,
      COALESCE(vp.is_draft, FALSE) AS is_draft_voiceprint,
      vp.thresholds_version AS voiceprint_thresholds_version,
      COALESCE(
        json_agg(
          json_build_object(
            'id', ep.id,
            'deviceName', ep.device_name,
            'dn', ep.dn,
            'lineIndex', ep.line_index,
            'recFlag', ep.rec_flag,
            'recProfileUuid', ep.rec_profile_uuid,
            'recProfileName', ep.rec_profile_name,
            'recMediaSource', ep.rec_media_source,
            'originalRecFlag', ep.original_rec_flag,
            'isRecOverridden', ep.is_rec_overridden,
            'lastSyncError', ep.last_sync_error,
            'isActive', ep.is_active
          )
          ORDER BY ep.device_name ASC, ep.line_index ASC
        ) FILTER (WHERE ep.id IS NOT NULL),
        '[]'::json
      ) AS endpoints
    FROM employees e
    LEFT JOIN voiceprints vp ON vp.employee_id = e.id
    LEFT JOIN employee_endpoints ep ON ep.employee_id = e.id AND ep.is_active = TRUE
    ${whereClause}
    GROUP BY e.id, vp.quality_score, vp.is_draft, vp.thresholds_version
    ${orderByClause}
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `,
    params,
  )

  return result.rows
}

/**
 * Counts how many active endpoints currently use each CUCM recording profile.
 *
 * @returns {Promise<Array<{ uuid: string|null, name: string|null, endpoint_count: number }>>}
 */
export async function selectEndpointCountsByProfile() {
  const res = await query(
    `
    SELECT
      rec_profile_uuid AS uuid,
      rec_profile_name AS name,
      COUNT(*)::int AS endpoint_count
    FROM employee_endpoints
    WHERE is_active = TRUE
      AND (rec_profile_uuid IS NOT NULL OR rec_profile_name IS NOT NULL)
    GROUP BY rec_profile_uuid, rec_profile_name
    `,
  )
  return res.rows
}

/**
 * Returns a sorted list of distinct non-empty department names among active employees.
 *
 * @returns {Promise<string[]>}
 */
export async function selectEmployeeDepartments() {
  const res = await query(
    `
    SELECT DISTINCT department
    FROM employees
    WHERE is_active = TRUE
      AND department IS NOT NULL
      AND BTRIM(department) <> ''
    ORDER BY department ASC
    `,
  )
  return res.rows.map((r) => r.department)
}
