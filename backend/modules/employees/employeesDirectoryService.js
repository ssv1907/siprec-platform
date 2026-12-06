// backend/modules/employees/employeesDirectoryService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Service layer for the employee directory and CUCM recording profile catalog.
 * Combines directory queries with live CUCM AXL recording profile lookups and endpoint usage counts.
 */

import { fetchRecordingProfiles } from '../../integrations/cucm-axl.js'
import { countFilteredEmployees, selectEmployeeDepartments, selectEmployeesWithEndpoints, selectEndpointCountsByProfile } from './employeesDirectoryQueries.js'

/**
 * Fetches paginated employee records, total matching count, and active department list in parallel.
 *
 * @param {Object} [filters={}] - Filter, sort, pagination, and ACL user options forwarded to directory queries.
 * @returns {Promise<{ total: number, employees: Object[], departments: string[] }>}
 */
export async function listEmployees(filters = {}) {
  const [total, employees, departments] = await Promise.all([countFilteredEmployees(filters), selectEmployeesWithEndpoints(filters), selectEmployeeDepartments()])
  return { total, employees, departments }
}

/**
 * Fetches CUCM recording profiles via AXL and annotates each profile with `endpointCount`
 * (matched by lowercase profile UUID first, falling back to exact profile name).
 *
 * @returns {Promise<Array<{ endpointCount: number, [key: string]: any }>>}
 */
export async function getCucmRecordingProfiles() {
  const [profiles, counts] = await Promise.all([fetchRecordingProfiles(), selectEndpointCountsByProfile().catch(() => [])])

  /** @type {Map<string, number>} */
  const byUuid = new Map()
  /** @type {Map<string, number>} */
  const byName = new Map()
  for (const row of counts) {
    const cnt = Number(row.endpoint_count || 0)
    if (row.uuid) {
      const key = String(row.uuid).toLowerCase()
      byUuid.set(key, (byUuid.get(key) || 0) + cnt)
    }
    if (row.name) {
      byName.set(String(row.name), (byName.get(String(row.name)) || 0) + cnt)
    }
  }

  return profiles.map((prof) => {
    const uuidKey = String(prof.uuid || '').toLowerCase()
    const count = byUuid.get(uuidKey) ?? byName.get(String(prof.name || '')) ?? 0
    return { ...prof, endpointCount: count }
  })
}
