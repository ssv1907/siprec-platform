// backend/modules/calls/callsListQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Parameterized PostgreSQL query builders for filtering, counting, sorting,
 * and paginating call records with row-level `controller` ACL enforcement and aggregated participant JSON.
 */

import { query } from '../../core/db.js'
import { appendCallAccessCondition } from '../auth/accessQueries.js'

/** @type {Record<string, string>} */
const SORT_COLUMNS_MAP = Object.freeze({
  id: 'c.id',
  startedAt: 'c.started_at',
  durationSec: 'c.duration_sec',
  status: 'c.status',
  callType: 'c.call_type',
  audioSizeBytes: 'c.audio_size_bytes',
})

/** Maps UI sort keys to whitelisted SQL column expressions to prevent SQL injection. */
function resolveOrderByClause(sortBy = 'startedAt', sortDir = 'desc') {
  const column = SORT_COLUMNS_MAP[sortBy] || SORT_COLUMNS_MAP.startedAt
  const direction = String(sortDir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'
  return `ORDER BY ${column} ${direction} NULLS LAST, c.id DESC`
}

/** Builds a parameterized `WHERE` clause and bind array from call list filter criteria. */
function buildCallsWhereClause(filters = {}) {
  const { user = null, scope = null, status = null, statuses = null, callType = null, employeeId = null, search = null } = filters
  /** @type {string[]} */
  const conditions = []
  /** @type {any[]} */
  const params = []

  const aclCondition = appendCallAccessCondition(user, params, 'c')
  if (aclCondition) {
    conditions.push(aclCondition)
  }

  if (scope === 'active') {
    conditions.push(`c.status = 'recording'`)
  } else if (scope === 'archive') {
    conditions.push(`c.status <> 'recording'`)
  }

  if (Array.isArray(statuses) && statuses.length > 0) {
    params.push(statuses)
    conditions.push(`c.status = ANY($${params.length}::text[])`)
  } else if (status) {
    const splitStatuses = String(status)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (splitStatuses.length > 1) {
      params.push(splitStatuses)
      conditions.push(`c.status = ANY($${params.length}::text[])`)
    } else if (splitStatuses.length === 1) {
      params.push(splitStatuses.at(0))
      conditions.push(`c.status = $${params.length}`)
    }
  }

  if (callType) {
    params.push(callType)
    conditions.push(`c.call_type = $${params.length}`)
  }

  if (employeeId) {
    params.push(employeeId)
    conditions.push(`
      EXISTS (
        SELECT 1
        FROM call_participants cp_emp
        WHERE cp_emp.call_id = c.id
          AND cp_emp.employee_id = $${params.length}
      )
    `)
  }

  if (search) {
    params.push(`%${search}%`)
    const idx = params.length

    // Match exact numeric call ID when the query looks like "123" or "#123", alongside substring search
    const numericIdMatch = /^#?(\d+)$/.exec(search.trim())
    let idCondition = `c.id::text ILIKE $${idx}`
    if (numericIdMatch) {
      params.push(Number(numericIdMatch.at(1)))
      idCondition = `(c.id = $${params.length} OR c.id::text ILIKE $${idx})`
    }

    conditions.push(`
      (
        ${idCondition}
        OR c.caller_dn ILIKE $${idx}
        OR c.callee_dn ILIKE $${idx}
        OR c.cms_space_uri ILIKE $${idx}
        OR c.summary_markdown ILIKE $${idx}
        OR EXISTS (
          SELECT 1
          FROM call_participants cp_s
          WHERE cp_s.call_id = c.id
            AND (
              cp_s.display_name ILIKE $${idx}
              OR COALESCE(cp_s.sip_aor, '') ILIKE $${idx}
              OR COALESCE(cp_s.device_name, '') ILIKE $${idx}
            )
        )
        OR EXISTS (
          SELECT 1
          FROM transcript_segments ts
          WHERE ts.call_id = c.id
            AND ts.edited_text ILIKE $${idx}
        )
      )
    `)
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { whereSql, params }
}

/**
 * Counts total call records matching `filters` (including row-level ACL restrictions).
 *
 * @param {Object} [filters={}] - Filter options (`user`, `scope`, `status`, `statuses`, `callType`, `employeeId`, `search`).
 * @returns {Promise<number>}
 */
export async function countFilteredCalls(filters = {}) {
  const { whereSql, params } = buildCallsWhereClause(filters)
  const result = await query(`SELECT COUNT(*)::int AS total FROM calls c ${whereSql}`, params)
  return result.rows.at(0)?.total ?? 0
}

/**
 * Fetches a paginated, sorted list of calls matching `filters`, joined with `processing_jobs`
 * status and an aggregated JSON array of `call_participants`.
 *
 * @param {Object} [filters={}]
 * @param {{ id: string|number, role: string }|null} [filters.user=null] - Authenticated user for ACL filtering.
 * @param {'active'|'archive'|null} [filters.scope=null] - Restricts to `'recording'` or non-recording calls.
 * @param {string|null} [filters.status=null] - Single status or comma-separated status list.
 * @param {string[]|null} [filters.statuses=null] - Explicit array of status values.
 * @param {string|null} [filters.callType=null] - Call type filter (e.g., `'point_to_point'`, `'conference'`).
 * @param {string|number|null} [filters.employeeId=null] - Filter calls involving a specific employee ID.
 * @param {string|null} [filters.search=null] - Free-text search across IDs, DNs, summaries, participants, and transcripts.
 * @param {number} [filters.limit=30] - Page size.
 * @param {number} [filters.offset=0] - Pagination offset.
 * @param {string} [filters.sortBy='startedAt'] - Whitelisted sort column key.
 * @param {'asc'|'desc'} [filters.sortDir='desc'] - Sort direction.
 * @returns {Promise<Object[]>}
 */
export async function selectFilteredCalls(filters = {}) {
  const { limit = 30, offset = 0, sortBy = 'startedAt', sortDir = 'desc' } = filters
  const { whereSql, params } = buildCallsWhereClause(filters)
  const orderBySql = resolveOrderByClause(sortBy, sortDir)

  params.push(limit)
  const limitIdx = params.length
  params.push(offset)
  const offsetIdx = params.length

  const result = await query(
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
      pj.status AS job_status,
      pj.current_stage,
      pj.stage_started_at,
      pj.stage_timings_ms,
      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id', cp.id,
              'employeeId', cp.employee_id,
              'displayName', cp.display_name,
              'channelRole', cp.channel_role,
              'speakerLabel', cp.speaker_label,
              'sipAor', cp.sip_aor,
              'deviceName', cp.device_name,
              'isFormerEmployee', cp.is_former_employee,
              'identificationSrc', cp.identification_src,
              'similarityScore', cp.similarity_score
            )
            ORDER BY cp.id ASC
          )
          FROM call_participants cp
          WHERE cp.call_id = c.id
        ),
        '[]'::json
      ) AS participants
    FROM calls c
    LEFT JOIN processing_jobs pj ON pj.call_id = c.id
    ${whereSql}
    ${orderBySql}
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `,
    params,
  )

  return result.rows
}
