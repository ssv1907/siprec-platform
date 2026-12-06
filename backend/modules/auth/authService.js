// backend/modules/auth/authService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Business logic for Active Directory authentication and RBAC user lifecycle management.
 * Handles first-user automatic admin bootstrap, transactional user provisioning, supervisor
 * hierarchy validation, and last-active-admin deletion/demotion safeguards.
 */

import { logAudit } from '../../core/audit.js'
import { query, withTransaction } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { authenticateAdUser, lookupAdUser, searchAdUsers } from '../../integrations/ldap-auth.js'
import { signUserToken } from './authMiddleware.js'

const log = createLogger('AUTH-SERVICE')

/** Supported platform RBAC roles. */
export const ALLOWED_ROLES = Object.freeze(['admin', 'supervisor', 'controller'])

/**
 * Creates an `Error` annotated with an HTTP `statusCode` for Express error-handling middleware.
 *
 * @param {number} statusCode
 * @param {string} message
 * @returns {Error & { statusCode?: number }}
 */
function createServiceError(statusCode, message) {
  /** @type {Error & { statusCode?: number }} */
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/**
 * Authenticates credentials against Active Directory and issues a platform JWT.
 * Automatically bootstraps the very first user in an empty `users` table as an active `admin`;
 * subsequent users must be pre-provisioned by an administrator.
 *
 * @param {Object} params
 * @param {string} params.login - AD username, UPN, or email.
 * @param {string} params.password - AD password.
 * @param {string|undefined} [params.ipAddress] - Client IP address for audit logging.
 * @param {string|null} [params.userAgent=null] - Client HTTP User-Agent string.
 * @returns {Promise<{ token: string, user: { id: number, username: string, email: string|null, fullName: string, role: string } }>}
 */
export async function loginWithActiveDirectory({ login, password, ipAddress, userAgent = null }) {
  let adProfile = null
  try {
    adProfile = await authenticateAdUser(login, password)
  } catch (err) {
    log.error('Active Directory access error during login:', err)
    throw createServiceError(502, 'The Active Directory authorization server is temporarily unavailable.')
  }

  if (!adProfile) {
    await logAudit({
      username: login.trim(),
      action: 'auth.login_failed',
      ipAddress,
      userAgent,
    })
    throw createServiceError(401, 'Incorrect Active Directory login or password.')
  }

  const existingRes = await query(
    `
    SELECT id, username, email, full_name, role, is_active
    FROM users
    WHERE LOWER(username) = LOWER($1)
       OR ($2::text IS NOT NULL AND LOWER(email) = LOWER($2))
    LIMIT 1
    `,
    [adProfile.username, adProfile.email],
  )

  let dbUser = existingRes.rows.at(0) || null

  if (!dbUser) {
    // Bootstrap the first ever authenticated AD user as the initial platform administrator
    const countRes = await query(`SELECT COUNT(*)::int AS cnt FROM users`)
    const isFirstUser = (countRes.rows.at(0)?.cnt ?? 0) === 0

    if (!isFirstUser) {
      await logAudit({
        username: adProfile.username,
        action: 'auth.access_denied_unprovisioned',
        ipAddress,
        userAgent,
      })
      throw createServiceError(403, 'Your AD account is confirmed, but platform access has not yet been granted by the administrator.')
    }

    const insertRes = await query(
      `
      INSERT INTO users (username, email, full_name, role, auth_provider, is_active)
      VALUES ($1, $2, $3, 'admin', 'ldap', TRUE)
      RETURNING id, username, email, full_name, role, is_active
      `,
      [adProfile.username, adProfile.email, adProfile.fullName || adProfile.username],
    )
    dbUser = insertRes.rows.at(0)
    log.info(`The first platform administrator was registered automatically: ${dbUser.username}`)
  } else {
    if (!dbUser.is_active) {
      throw createServiceError(403, 'Access to the platform for your account is blocked.')
    }

    // Sync latest email and display name from Active Directory on each login
    const updRes = await query(
      `
      UPDATE users
      SET email     = COALESCE($1, email),
          full_name = COALESCE($2, full_name)
      WHERE id = $3
      RETURNING id, username, email, full_name, role, is_active
      `,
      [adProfile.email, adProfile.fullName, dbUser.id],
    )
    dbUser = updRes.rows.at(0)
  }

  const token = await signUserToken(dbUser)

  await logAudit({
    userId: dbUser.id,
    username: dbUser.username,
    action: 'auth.login_success',
    targetType: 'user',
    targetId: dbUser.id,
    ipAddress,
    userAgent,
    details: { role: dbUser.role },
  })

  return {
    token,
    user: {
      id: dbUser.id,
      username: dbUser.username,
      email: dbUser.email,
      fullName: dbUser.full_name,
      role: dbUser.role,
    },
  }
}

/**
 * Queries Active Directory for up to 15 matching active user accounts.
 *
 * @param {string} queryStr - Substring search query.
 * @returns {Promise<Array<{ username: string, email: string|null, fullName: string, department: string|null, upn: string|null }>>}
 */
export async function searchDirectoryUsers(queryStr) {
  try {
    return await searchAdUsers(queryStr, 15)
  } catch (err) {
    log.error('Error searching for users in Active Directory:', err)
    throw createServiceError(502, 'Failed to perform a search in Active Directory.')
  }
}

/**
 * Returns all provisioned platform users joined with their assigned supervisor's name.
 *
 * @returns {Promise<Object[]>}
 */
export async function listPlatformUsers() {
  const result = await query(
    `
    SELECT u.id, u.username, u.email, u.full_name, u.role, u.auth_provider, u.is_active,
           u.supervisor_id, s.full_name AS supervisor_full_name, s.username AS supervisor_username,
           u.created_at, u.updated_at
    FROM users u
    LEFT JOIN users s ON s.id = u.supervisor_id
    ORDER BY u.id ASC
    `,
  )
  return result.rows
}

/**
 * Verifies an account in Active Directory and creates or reactivates the corresponding platform user.
 * When `role === 'controller'`, validates that `supervisorId` points to an existing `'supervisor'` user.
 *
 * @param {Object} params
 * @param {string} params.username - AD login, UPN, or email.
 * @param {string|null} [params.email] - Optional fallback email if missing in AD.
 * @param {string|null} [params.fullName] - Optional fallback display name if missing in AD.
 * @param {string} params.role - Target role (`'admin' | 'supervisor' | 'controller'`).
 * @param {number|string|null} [params.supervisorId=null] - Assigned supervisor ID (applies only to `'controller'`).
 * @param {{ id: number, username: string }} params.actor - Admin performing the operation.
 * @param {string|undefined} [params.ipAddress]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<Object>}
 */
export async function provisionPlatformUser({ username, email, fullName, role, supervisorId = null, actor, ipAddress, userAgent = null }) {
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
    let validSupervisorId = null
    if (role === 'controller' && supervisorId !== null && supervisorId !== '') {
      const supNum = Number(supervisorId)
      if (!Number.isInteger(supNum) || supNum <= 0) {
        throw createServiceError(400, 'Invalid supervisor ID.')
      }
      const supRes = await client.query(`SELECT id, role FROM users WHERE id = $1`, [supNum])
      const supRow = supRes.rows.at(0)
      if (!supRow || supRow.role !== 'supervisor') {
        throw createServiceError(400, 'The specified user is not a supervisor.')
      }
      validSupervisorId = supNum
    }

    const existing = await client.query(`SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1 FOR UPDATE`, [normalizedUsername])

    let saved = null
    if (existing.rows.length > 0) {
      const existingId = existing.rows.at(0).id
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
        [normalizedEmail, normalizedFullName, role, role === 'controller' ? validSupervisorId : null, existingId],
      )
      saved = upd.rows.at(0)
    } else {
      const ins = await client.query(
        `
        INSERT INTO users (username, email, full_name, role, supervisor_id, auth_provider, is_active, created_by)
        VALUES ($1, $2, $3, $4, $5, 'ldap', TRUE, $6)
        RETURNING id, username, email, full_name, role, supervisor_id, is_active
        `,
        [normalizedUsername, normalizedEmail, normalizedFullName, role, role === 'controller' ? validSupervisorId : null, actor.id],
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
        details: { username: saved.username, role: saved.role },
      },
      client,
    )

    return saved
  })
}

/**
 * Updates a platform user's role, active status, or supervisor assignment inside a locked transaction.
 * Prevents demoting or deactivating the last remaining active administrator.
 *
 * @param {Object} params
 * @param {number} params.targetId - Target user ID.
 * @param {string|undefined} [params.role] - New role.
 * @param {boolean|undefined} [params.isActive] - New active flag.
 * @param {number|string|null|undefined} [params.supervisorId] - New supervisor ID (cleared automatically if role !== `'controller'`).
 * @param {{ id: number, username: string }} params.actor - Admin performing the update.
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

    const nextRole = role ?? targetUser.role
    const nextActive = typeof isActive === 'boolean' ? isActive : targetUser.is_active

    // Guard against locking out the system by removing or disabling the sole active admin
    if (targetUser.role === 'admin' && targetUser.is_active && (nextRole !== 'admin' || !nextActive)) {
      const adminsRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE AND id <> $1`, [targetId])
      if ((adminsRes.rows.at(0)?.cnt ?? 0) === 0) {
        throw createServiceError(400, 'It is impossible to deactivate or lower the role of the only active administrator.')
      }
    }

    let nextSupervisorId = targetUser.supervisor_id ?? null
    if (nextRole !== 'controller') {
      nextSupervisorId = null
    } else if (supervisorId !== undefined) {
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
 * Blocks self-deletion and prevents deleting the last active administrator.
 *
 * @param {Object} params
 * @param {number} params.targetId - User ID to delete.
 * @param {{ id: number, username: string }} params.actor - Admin performing the deletion.
 * @param {string|undefined} [params.ipAddress]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<{ id: number, username: string }>}
 */
export async function deletePlatformUser({ targetId, actor, ipAddress, userAgent = null }) {
  return withTransaction(async (client) => {
    if (Number(targetId) === Number(actor?.id)) {
      throw createServiceError(400, 'It is impossible to delete your own account.')
    }

    const targetRes = await client.query(`SELECT id, username, role, is_active FROM users WHERE id = $1 FOR UPDATE`, [targetId])
    const targetUser = targetRes.rows.at(0)
    if (!targetUser) {
      throw createServiceError(404, 'User not found.')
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
