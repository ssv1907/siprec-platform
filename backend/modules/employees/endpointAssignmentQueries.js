// backend/modules/employees/endpointAssignmentQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Parameterized PostgreSQL queries for exclusive 1:1 assignment of CUCM
 * recording endpoints (`employee_endpoints`) to RBAC controllers (`controller_targets`).
 */

import { query } from '../../core/db.js'

/**
 * Returns active controllers available to `actor` for endpoint assignment:
 * - `supervisor` receives only their own active subordinate controllers.
 * - `admin` receives all active controllers along with their supervisor info.
 *
 * @param {{ id: number|string, role: string }} actor - Authenticated caller.
 * @returns {Promise<Object[]>}
 */
export async function selectAssignableControllers(actor) {
  /** @type {any[]} */
  const params = []
  let supervisorFilter = ''

  if (actor.role === 'supervisor') {
    params.push(actor.id)
    supervisorFilter = `AND u.supervisor_id = $1`
  }

  const res = await query(
    `
    SELECT u.id,
           u.username,
           u.full_name,
           u.supervisor_id,
           s.full_name AS supervisor_full_name,
           s.username AS supervisor_username
    FROM users u
    LEFT JOIN users s ON s.id = u.supervisor_id
    WHERE u.role = 'controller'
      AND u.is_active = TRUE
      ${supervisorFilter}
    ORDER BY u.full_name ASC, u.username ASC
    `,
    params,
  )

  return res.rows
}

/**
 * Locks and fetches target endpoints together with any existing controller assignment.
 *
 * @param {import('pg').PoolClient} client - Active transaction client.
 * @param {number[]} endpointIds - Validated positive endpoint IDs.
 * @returns {Promise<Object[]>}
 */
export async function selectEndpointsWithAssignments(client, endpointIds) {
  const res = await client.query(
    `
    SELECT ep.id,
           ep.employee_id,
           ep.device_name,
           ep.dn,
           ep.rec_flag,
           ep.is_active,
           ct.id AS assignment_id,
           ct.user_id AS controller_id,
           ctrl.full_name AS controller_name,
           ctrl.username AS controller_username,
           ctrl.supervisor_id AS controller_supervisor_id,
           ct.assigned_by,
           assigner.full_name AS assigned_by_name,
           assigner.role AS assigned_by_role,
           ct.assigned_at
    FROM employee_endpoints ep
    LEFT JOIN controller_targets ct ON ct.endpoint_id = ep.id
    LEFT JOIN users ctrl ON ctrl.id = ct.user_id
    LEFT JOIN users assigner ON assigner.id = ct.assigned_by
    WHERE ep.id = ANY($1::bigint[])
    FOR UPDATE OF ep
    `,
    [endpointIds],
  )

  return res.rows
}

/**
 * Inserts or atomically reassigns an exclusive `endpoint_id` target to `controllerId`.
 *
 * @param {import('pg').PoolClient} client - Active transaction client.
 * @param {{ controllerId: number, endpointId: number, assignedBy: number }} params
 * @returns {Promise<void>}
 */
export async function upsertEndpointAssignment(client, { controllerId, endpointId, assignedBy }) {
  await client.query(
    `
    INSERT INTO controller_targets (user_id, endpoint_id, assigned_by, assigned_at)
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (endpoint_id) WHERE endpoint_id IS NOT NULL
    DO UPDATE SET
      user_id     = EXCLUDED.user_id,
      assigned_by = EXCLUDED.assigned_by,
      assigned_at = NOW()
    `,
    [controllerId, endpointId, assignedBy],
  )
}

/**
 * Removes any controller assignment for `endpointId`.
 *
 * @param {import('pg').PoolClient} client - Active transaction client.
 * @param {number} endpointId
 * @returns {Promise<void>}
 */
export async function deleteEndpointAssignment(client, endpointId) {
  await client.query(`DELETE FROM controller_targets WHERE endpoint_id = $1`, [endpointId])
}
