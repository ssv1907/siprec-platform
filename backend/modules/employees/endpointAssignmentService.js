// backend/modules/employees/endpointAssignmentService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Transactional service orchestrating CUCM recording endpoint assignments
 * and unassignments for RBAC controllers, combining hierarchy guards, queries, and audit logging.
 */

import { logAudit } from '../../core/audit.js'
import { withTransaction } from '../../core/db.js'
import { createServiceError } from '../auth/authService.js'
import { validateEndpointAssignmentRows, validateTargetController } from './endpointAssignmentGuards.js'
import { deleteEndpointAssignment, selectAssignableControllers, selectEndpointsWithAssignments, upsertEndpointAssignment } from './endpointAssignmentQueries.js'

/**
 * Lists active controllers that `actor` is permitted to assign recording devices to.
 *
 * @param {{ id: number|string, role: string }} actor
 * @returns {Promise<Object[]>}
 */
export async function listAssignableControllers(actor) {
  return selectAssignableControllers(actor)
}

/**
 * Atomically assigns or unassigns one or more CUCM endpoints (`endpointIds`) to a controller (`controllerId`).
 * Passing `controllerId = null` explicitly unassigns the selected endpoints.
 *
 * @param {Object} params
 * @param {number[]} params.endpointIds - Positive endpoint IDs.
 * @param {number|null} [params.controllerId=null] - Target controller ID, or `null` to unassign.
 * @param {{ id: number, username: string, role: string }} params.actor - Authenticated supervisor or admin.
 * @param {string|undefined} [params.ipAddress]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<{ updatedCount: number, controller: { id: number, username: string, fullName: string }|null }>}
 */
export async function assignEndpointsToController({ endpointIds, controllerId = null, actor, ipAddress, userAgent = null }) {
  const uniqueIds = [...new Set(endpointIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
  if (uniqueIds.length === 0) {
    throw createServiceError(400, 'Please select at least one valid device.')
  }

  const normalizedControllerId = controllerId === null ? null : Number(controllerId)
  if (normalizedControllerId !== null && (!Number.isInteger(normalizedControllerId) || normalizedControllerId <= 0)) {
    throw createServiceError(400, 'Invalid controller ID.')
  }

  return withTransaction(async (client) => {
    let targetController = null
    if (normalizedControllerId !== null) {
      targetController = await validateTargetController(client, {
        controllerId: normalizedControllerId,
        actor,
      })
    }

    const lockedRows = await selectEndpointsWithAssignments(client, uniqueIds)
    validateEndpointAssignmentRows({
      rows: lockedRows,
      endpointIds: uniqueIds,
      controllerId: normalizedControllerId,
      actor,
    })

    for (const row of lockedRows) {
      if (normalizedControllerId !== null) {
        await upsertEndpointAssignment(client, {
          controllerId: normalizedControllerId,
          endpointId: Number(row.id),
          assignedBy: Number(actor.id),
        })
      } else {
        await deleteEndpointAssignment(client, Number(row.id))
      }
    }

    await logAudit(
      {
        userId: actor.id,
        username: actor.username,
        action: normalizedControllerId !== null ? 'controller.endpoints_assigned' : 'controller.endpoints_unassigned',
        targetType: 'controller',
        targetId: normalizedControllerId ?? 'unassigned',
        ipAddress,
        userAgent,
        details: {
          actorRole: actor.role,
          controllerId: targetController?.id ?? null,
          controllerUsername: targetController?.username ?? null,
          endpoints: lockedRows.map((r) => ({ id: r.id, deviceName: r.device_name, dn: r.dn })),
        },
      },
      client,
    )

    return {
      updatedCount: lockedRows.length,
      controller: targetController
        ? {
            id: targetController.id,
            username: targetController.username,
            fullName: targetController.full_name,
          }
        : null,
    }
  })
}
