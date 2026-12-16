// backend/modules/auth/userManagementService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview RBAC platform user provisioning, hierarchy validation, and lifecycle service.
 * Enforces role boundaries: administrators provision `supervisor`/`admin` accounts, while supervisors
 * provision and manage their own subordinate `controller` accounts.
 */

import { logAudit } from '../../core/audit.js'
import { query, withTransaction } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { lookupAdUser } from '../../integrations/ldap-auth.js'
import { createServiceError } from './authService.js'

const log = createLogger('USER-MGMT-SERVICE')

/**
 * Returns platform users visible to `actor`:
 * - `admin` sees all provisioned users with supervisor info and assigned endpoint counts.
 * - `supervisor` sees only themselves and their subordinate `controller` accounts.
 *
 * @param {{ id: number|string, role: string }} actor - Authenticated caller.
 * @returns {Promise<Object[]>}
 */
export async function listPlatformUsers(actor) {
  /** @type {any[]} */
  const params = []
  let whereClause = ''

  if (actor?.role === 'supervisor') {
    params.push(actor.id)
    whereClause = `WHERE u.id = $1 OR (u.role = 'controller' AND u.supervisor_id = $1)`
  }

  const result = await query(
    `
    SELECT u.id, u.username, u.email, u.full_name, u.role, u.auth_provider, u.is_active,
           u.supervisor_id, s.full_name AS supervisor_full_name, s.username AS supervisor_username,
           COALESCE(ep_cnt.cnt, 0)::int AS assigned_endpoints_count,
           u.created_at, u.updated_at
    FROM users u
    LEFT JOIN users s ON s.id = u.supervisor_id
    LEFT JOIN (
      SELECT user_id, COUNT(*)::int AS cnt
      FROM controller_targets
      WHERE endpoint_id IS NOT NULL
      GROUP BY user_id
    ) ep_cnt ON ep_cnt.user_id = u.id
    ${whereClause}
    ORDER BY u.id ASC
    `,
    params,
  )
  return result.rows
}

/**
 * Verifies an account in Active Directory and creates or reactivates the corresponding platform user.
 * Enforces actor-specific role creation rules (`admin` -> `supervisor`/`admin`; `supervisor` -> `controller`).
 *
 * @param {Object} params
 * @param {string} params.username - AD login, UPN, or email.
 * @param {string|null} [params.email] - Optional fallback email if missing in AD.
 * @param {string|null} [params.fullName] - Optional fallback display name if missing in AD.
 * @param {string} params.role - Target role (`'admin' | 'supervisor' | 'controller'`).
 * @param {number|string|null} [params.supervisorId=null] - Supervisor ID override (admins only).
 * @param {{ id: number, username: string, role: string }} params.actor - Authenticated actor.
 * @param {string|undefined} [params.ipAddress]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<Object>}
 */
export async function provisionPlatformUser({ username, email, fullName, role, supervisorId = null, actor, ipAddress, userAgent = null }) {
  if (actor.role === 'admin' && role === 'controller') {
    throw createServiceError(403, 'Administrators can only assign Supervisor or Administrator roles. Controllers are added by Supervisors.')
  }
  if (actor.role === 'supervisor' && role !== 'controller') {
    throw createServiceError(403, 'Supervisors can only add users with the Controller role.')
  }

  let adUser = null
  try {
    adUser = await lookupAdUser(username)
  } catch (err) {
    log.error('Error checking the user in Active Directory:', err)
    throw createServiceError(502, 'The Active Directory server is temporarily unavailable.')
  }
  if (!adUser) {
    throw createServiceError(404, `User "${username.trim()}" not found in Active Directory or their account is disabled.`)
  }

  const normalizedUsername = adUser.username.trim()
  const normalizedEmail = adUser.email || (typeof email === 'string' && email.trim() ? email.trim() : null)
  const normalizedFullName = adUser.fullName || (typeof fullName === 'string' && fullName.trim() ? fullName.trim() : normalizedUsername)

  return withTransaction(async (client) => {
    const validSupervisorId = actor.role === 'supervisor' ? Number(actor.id) : null
    if (role === 'controller' && !validSupervisorId && supervisorId) {
      throw createServiceError(400, 'Controllers must be provisioned by a supervisor.')
    }

    const existing = await client.query(`SELECT id, role, supervisor_id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1 FOR UPDATE`, [normalizedUsername])
    let saved = null

    if (existing.rows.length > 0) {
      const existingRow = existing.rows.at(0)
      if (actor.role === 'supervisor' && existingRow.role !== 'controller') {
        throw createServiceError(403, 'Cannot overwrite an existing administrator or supervisor account.')
      }
      if (actor.role === 'supervisor' && existingRow.supervisor_id && Number(existingRow.supervisor_id) !== Number(actor.id)) {
        throw createServiceError(403, 'This controller is already assigned to another supervisor.')
      }

      const upd = await client.query(
        `
        UPDATE users
        SET email         = COALESCE($1, email),
            full_name     = COALESCE($2, full_name),
            role          = $3,
            supervisor_id = $4,
            is_active     = TRUE
        WHERE id = $5
        RETURNING id, username, email, full_name, role, supervisor_id, is_active
        `,
        [normalizedEmail, normalizedFullName, role, validSupervisorId, existingRow.id],
      )
      saved = upd.rows.at(0)
    } else {
      const ins = await client.query(
        `
        INSERT INTO users (username, email, full_name, role, supervisor_id, auth_provider, is_active, created_by)
        VALUES ($1, $2, $3, $4, $5, 'ldap', TRUE, $6)
        RETURNING id, username, email, full_name, role, supervisor_id, is_active
        `,
        [normalizedUsername, normalizedEmail, normalizedFullName, role, validSupervisorId, actor.id],
      )
      saved = ins.rows.at(0)
    }

    await logAudit(
      {
        userId: actor.id,
        username: actor.username,
        action: 'users.provisioned',
        targetType: 'user',
        targetId: saved.id,
        ipAddress,
        userAgent,
        details: { username: saved.username, role: saved.role, supervisorId: saved.supervisor_id },
      },
      client,
    )

    return saved
  })
}
/**
 * Updates a platform user's role, active status, or supervisor assignment inside a locked transaction.
 * Supervisors may only toggle `isActive` on their own subordinate controllers.
 *
 * @param {Object} params
 * @param {number} params.targetId - Target user ID.
 * @param {string|undefined} [params.role] - New role (admin only).
 * @param {boolean|undefined} [params.isActive] - New active flag.
 * @param {number|string|null|undefined} [params.supervisorId] - New supervisor ID.
 * @param {{ id: number, username: string, role: string }} params.actor - Authenticated actor.
 * @param {string|undefined} [params.ipAddress]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<Object>}
 */
export async function updatePlatformUser({ targetId, role, isActive, supervisorId, actor, ipAddress, userAgent = null }) {
  return withTransaction(async (client) => {
    const targetRes = await client.query(`SELECT id, username, role, is_active, supervisor_id FROM users WHERE id = $1 FOR UPDATE`, [targetId])
    const targetUser = targetRes.rows.at(0)
    if (!targetUser) {
      throw createServiceError(404, 'User not found.')
    }

    if (actor.role === 'supervisor') {
      if (targetUser.role !== 'controller' || Number(targetUser.supervisor_id) !== Number(actor.id)) {
        throw createServiceError(403, 'Supervisors can only manage their own subordinate controllers.')
      }
      if (role !== undefined && role !== 'controller') {
        throw createServiceError(403, 'Supervisors cannot change user roles.')
      }
    }

    const nextRole = role ?? targetUser.role
    const nextActive = typeof isActive === 'boolean' ? isActive : targetUser.is_active

    if (actor.role === 'admin' && nextRole === 'controller' && targetUser.role !== 'controller') {
      throw createServiceError(403, 'Administrators cannot assign the Controller role directly.')
    }

    if (targetUser.role === 'admin' && targetUser.is_active && (nextRole !== 'admin' || !nextActive)) {
      const adminsRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1`, [targetId])
      if ((adminsRes.rows.at(0)?.cnt ?? 0) === 0) {
        throw createServiceError(400, 'It is impossible to deactivate or lower the role of the only active administrator.')
      }
    }

    let nextSupervisorId = targetUser.supervisor_id ?? null
    if (nextRole !== 'controller') {
      nextSupervisorId = null
    } else if (actor.role === 'admin' && supervisorId !== undefined) {
      if (supervisorId === null || supervisorId === '') {
        nextSupervisorId = null
      } else {
        const supNum = Number(supervisorId)
        if (!Number.isInteger(supNum) || supNum <= 0 || supNum === targetId) {
          throw createServiceError(400, 'Invalid supervisor ID.')
        }
        const supRes = await client.query(`SELECT id, role FROM users WHERE id = $1`, [supNum])
        const supRow = supRes.rows.at(0)
        if (!supRow || supRow.role !== 'supervisor') {
          throw createServiceError(400, 'The specified user is not a supervisor.')
        }
        nextSupervisorId = supNum
      }
    }

    const result = await client.query(
      `
      UPDATE users
      SET role          = $1,
          is_active     = $2,
          supervisor_id = $3
      WHERE id = $4
      RETURNING id, username, email, full_name, role, supervisor_id, is_active
      `,
      [nextRole, nextActive, nextSupervisorId, targetId],
    )

    const updated = result.rows.at(0)

    await logAudit(
      {
        userId: actor.id,
        username: actor.username,
        action: 'users.updated',
        targetType: 'user',
        targetId: updated.id,
        ipAddress,
        userAgent,
        details: { role: updated.role, isActive: updated.is_active, supervisorId: updated.supervisor_id },
      },
      client,
    )

    return updated
  })
}

/**
 * Deletes a platform user account by ID.
 * Supervisors may only delete their own subordinate controllers.
 *
 * @param {Object} params
 * @param {number} params.targetId - User ID to delete.
 * @param {{ id: number, username: string, role: string }} params.actor - Authenticated actor.
 * @param {string|undefined} [params.ipAddress]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<{ id: number, username: string }>}
 */
export async function deletePlatformUser({ targetId, actor, ipAddress, userAgent = null }) {
  return withTransaction(async (client) => {
    if (Number(targetId) === Number(actor?.id)) {
      throw createServiceError(400, 'It is impossible to delete your own account.')
    }

    const targetRes = await client.query(`SELECT id, username, role, is_active, supervisor_id FROM users WHERE id = $1 FOR UPDATE`, [targetId])
    const targetUser = targetRes.rows.at(0)
    if (!targetUser) {
      throw createServiceError(404, 'User not found.')
    }

    if (actor.role === 'supervisor') {
      if (targetUser.role !== 'controller' || Number(targetUser.supervisor_id) !== Number(actor.id)) {
        throw createServiceError(403, 'Supervisors can only delete their own subordinate controllers.')
      }
    }

    if (targetUser.role === 'admin' && targetUser.is_active) {
      const adminsRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1`, [targetId])
      if ((adminsRes.rows.at(0)?.cnt ?? 0) === 0) {
        throw createServiceError(400, 'It is impossible to delete the only active administrator.')
      }
    }

    await client.query(`DELETE FROM users WHERE id = $1`, [targetId])

    await logAudit(
      {
        userId: actor.id,
        username: actor.username,
        action: 'users.deleted',
        targetType: 'user',
        targetId: targetUser.id,
        ipAddress,
        userAgent,
        details: { username: targetUser.username, role: targetUser.role },
      },
      client,
    )

    return { id: targetUser.id, username: targetUser.username }
  })
}
