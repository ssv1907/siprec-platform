// backend/modules/employees/endpointAssignmentGuards.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Validation and hierarchy guards for CUCM endpoint-to-controller assignments.
 * Enforces supervisor-controller ownership, active recording state checks, and strict
 * 1:1 device exclusivity (a device must be explicitly unassigned before being assigned to another controller).
 */

import { createServiceError } from '../auth/authService.js'

/**
 * Validates that `controllerId` belongs to an active `'controller'` user and,
 * when called by a `'supervisor'`, is directly subordinate to `actor.id`.
 *
 * @param {import('pg').PoolClient} client - Active transaction client.
 * @param {{ controllerId: number, actor: { id: number|string, role: string } }} params
 * @returns {Promise<{ id: number, username: string, full_name: string, supervisor_id: number|null }>}
 */
export async function validateTargetController(client, { controllerId, actor }) {
  const res = await client.query(
    `
    SELECT id, username, full_name, role, is_active, supervisor_id
    FROM users
    WHERE id = $1
    LIMIT 1
    `,
    [controllerId],
  )

  const target = res.rows.at(0)
  if (!target || target.role !== 'controller') {
    throw createServiceError(400, 'Target user must have the Controller role.')
  }
  if (!target.is_active) {
    throw createServiceError(400, 'Cannot assign devices to a blocked controller account.')
  }
  if (actor.role === 'supervisor' && Number(target.supervisor_id) !== Number(actor.id)) {
    throw createServiceError(403, 'Supervisors can only assign devices to their own subordinate controllers.')
  }

  return target
}

/**
 * Validates locked endpoint rows against RBAC ownership, recording state, and strict 1:1 exclusivity.
 *
 * @param {Object} params
 * @param {Object[]} params.rows - Locked rows from `selectEndpointsWithAssignments`.
 * @param {number[]} params.endpointIds - Requested endpoint IDs.
 * @param {number|null} params.controllerId - Target controller ID (`null` when unassigning).
 * @param {{ id: number|string, role: string }} params.actor - Authenticated actor.
 */
export function validateEndpointAssignmentRows({ rows, endpointIds, controllerId, actor }) {
  if (rows.length !== endpointIds.length) {
    throw createServiceError(404, 'One or more selected devices were not found.')
  }

  for (const row of rows) {
    if (!row.is_active) {
      throw createServiceError(400, `Device ${row.device_name} (${row.dn}) is inactive.`)
    }

    if (controllerId !== null && Number(row.rec_flag) !== 1 && Number(row.rec_flag) !== 2) {
      throw createServiceError(400, `Recording must be enabled on ${row.device_name} (${row.dn}) before assigning a controller.`)
    }

    const currentControllerId = row.controller_id ? Number(row.controller_id) : null
    if (currentControllerId === null) continue

    const ownerLabel = row.controller_name ? `${row.controller_name} (${row.controller_username})` : row.controller_username || `#${currentControllerId}`
    const assignerLabel = row.assigned_by_name ? `, assigned by ${row.assigned_by_name}` : ''

    // Supervisor can unassign only devices belonging to their own subordinate controllers
    if (actor.role === 'supervisor' && Number(row.controller_supervisor_id) !== Number(actor.id)) {
      throw createServiceError(403, `Device ${row.device_name} (${row.dn}) is assigned to ${ownerLabel} under another supervisor${assignerLabel}.`)
    }

    // Strict 1:1 exclusivity: must be explicitly unassigned before assigning to another controller
    if (controllerId !== null && currentControllerId !== Number(controllerId)) {
      throw createServiceError(409, `Conflict: Device ${row.device_name} (${row.dn}) is already assigned to ${ownerLabel}${assignerLabel}. Unassign it first.`)
    }
  }
}
