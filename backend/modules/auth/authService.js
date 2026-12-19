// backend/modules/auth/authService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Active Directory authentication and directory search service.
 * Handles first-user automatic admin bootstrap and JWT session issuance.
 */

import { logAudit } from '../../core/audit.js'
import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { authenticateAdUser, searchAdUsers } from '../../integrations/ldap-auth.js'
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
export function createServiceError(statusCode, message) {
  /** @type {Error & { statusCode?: number }} */
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/**
 * Authenticates credentials against Active Directory and issues a platform JWT.
 * Automatically bootstraps the very first user in an empty `users` table as an active `admin`;
 * subsequent users must be pre-provisioned by an administrator or supervisor.
 *
 * @param {Object} params
 * @param {string} params.login - AD username, UPN, or email.
 * @param {string} params.password - AD password.
 * @param {string|undefined} [params.ipAddress] - Client IP address for audit logging.
 * @param {string|null} [params.userAgent=null] - Client HTTP User-Agent string.
 * @returns {Promise<{ token: string, user: { id: number, username: string, email: string|null, fullName: string, role: string, supervisorName: string|null } }>}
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
    SELECT u.id,
           u.username,
           u.email,
           u.full_name,
           u.role,
           u.is_active,
           COALESCE(sup.full_name, sup.username) AS supervisor_name
    FROM users u
    LEFT JOIN users sup ON sup.id = u.supervisor_id
    WHERE LOWER(u.username) = LOWER($1)
       OR ($2::text IS NOT NULL AND LOWER(u.email) = LOWER($2))
    LIMIT 1
    `,
    [adProfile.username, adProfile.email],
  )

  let dbUser = existingRes.rows.at(0) || null

  if (!dbUser) {
    const countRes = await query(`SELECT COUNT(*)::int AS cnt FROM users`)
    const isFirstUser = (countRes.rows.at(0)?.cnt ?? 0) === 0

    if (!isFirstUser) {
      await logAudit({
        username: adProfile.username,
        action: 'auth.access_denied_unprovisioned',
        ipAddress,
        userAgent,
      })
      throw createServiceError(403, 'Your AD account is confirmed, but platform access has not yet been granted.')
    }

    const insertRes = await query(
      `
      INSERT INTO users (username, email, full_name, role, auth_provider, is_active)
      VALUES ($1, $2, $3, 'admin', 'ldap', TRUE)
      RETURNING id, username, email, full_name, role, is_active, NULL::text AS supervisor_name
      `,
      [adProfile.username, adProfile.email, adProfile.fullName || adProfile.username],
    )
    dbUser = insertRes.rows.at(0)
    log.info(`The first platform administrator was registered automatically: ${dbUser.username}`)
  } else {
    if (!dbUser.is_active) {
      throw createServiceError(403, 'Access to the platform for your account is blocked.')
    }

    const updRes = await query(
      `
      UPDATE users u
      SET email     = COALESCE($1, u.email),
          full_name = COALESCE($2, u.full_name)
      FROM (SELECT $3::bigint AS target_id) ref
      LEFT JOIN users sup ON sup.id = (SELECT supervisor_id FROM users WHERE id = $3)
      WHERE u.id = ref.target_id
      RETURNING u.id, u.username, u.email, u.full_name, u.role, u.is_active, COALESCE(sup.full_name, sup.username) AS supervisor_name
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
      supervisorName: dbUser.supervisor_name || null,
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
