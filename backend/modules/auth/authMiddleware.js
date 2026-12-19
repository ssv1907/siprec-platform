// backend/modules/auth/authMiddleware.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview JWT signing (`jose` HS256) and Express authentication/RBAC middleware.
 * Validates Bearer tokens (and optional `?token=` query params for HTML `<audio>` streaming),
 * re-verifies active user status in PostgreSQL on each request, and enforces role guards.
 */

import { SignJWT, jwtVerify } from 'jose'
import { config } from '../../core/config.js'
import { query } from '../../core/db.js'

if (!config.api.jwtSecret) {
  throw new Error('[AUTH] JWT_SECRET (config.api.jwtSecret) is not defined in .env.')
}

const jwtSecretKey = new TextEncoder().encode(config.api.jwtSecret)

/**
 * Issues a signed HS256 JWT valid for 8 hours containing core user identity claims.
 *
 * @param {{ id: string|number, username: string, email?: string|null, full_name?: string|null, role: string }} user
 * @returns {Promise<string>} Compact JWT string.
 */
export async function signUserToken(user) {
  return new SignJWT({
    username: user.username,
    email: user.email || null,
    fullName: user.full_name || user.username,
    role: user.role,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(String(user.id))
    .setIssuedAt()
    .setExpirationTime('8h')
    .sign(jwtSecretKey)
}

/**
 * Factory creating Express auth middleware that verifies the JWT, loads the live user record
 * from `users` (ensuring `is_active` is still true), and attaches `req.user`.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.allowQueryToken=false] - Whether to accept `?token=` when `Authorization` header is absent.
 * @returns {import('express').RequestHandler}
 */
function createAuthMiddleware({ allowQueryToken = false } = {}) {
  return async function verifyAuth(req, res, next) {
    try {
      const authHeader = req.headers.authorization || ''
      let token = ''

      if (authHeader.startsWith('Bearer ')) {
        token = authHeader.slice(7).trim()
      } else if (allowQueryToken && typeof req.query?.token === 'string') {
        token = req.query.token.trim()
      }

      if (!token) {
        return res.status(401).json({ error: 'Authorization required (token missing).' })
      }

      let payload = null
      try {
        const verified = await jwtVerify(token, jwtSecretKey)
        payload = verified.payload
      } catch {
        return res.status(401).json({ error: 'Session expired or token is invalid.' })
      }

      const userId = Number(payload.sub)
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Invalid user ID in token.' })
      }

      // Re-fetch user on every request so role changes or account deactivation take effect immediately
      const userRes = await query(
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
        WHERE u.id = $1
        LIMIT 1
        `,
        [userId],
      )

      const dbUser = userRes.rows.at(0)
      if (!dbUser || !dbUser.is_active) {
        return res.status(403).json({ error: 'Account deactivated or not found.' })
      }

      req.user = {
        id: dbUser.id,
        username: dbUser.username,
        email: dbUser.email,
        fullName: dbUser.full_name,
        role: dbUser.role,
        supervisorName: dbUser.supervisor_name || null,
      }

      return next()
    } catch (err) {
      return next(err)
    }
  }
}

/** Standard Express middleware requiring a `Bearer` token in the `Authorization` header. */
export const requireAuth = createAuthMiddleware({ allowQueryToken: false })

/** Express middleware allowing `?token=` query fallback (used by browser `<audio>` range requests). */
export const requireAudioAuth = createAuthMiddleware({ allowQueryToken: true })

/**
 * Builds an Express RBAC middleware allowing access only to users with one of `allowedRoles`.
 * Must be mounted after `requireAuth` / `requireAudioAuth`.
 *
 * @param {...string} allowedRoles - Permitted role names (e.g., `'admin'`, `'controller'`).
 * @returns {import('express').RequestHandler}
 */
export function requireRole(...allowedRoles) {
  return function roleGuard(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'User is not authenticated.' })
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Insufficient permissions. Required role: ${allowedRoles.join(' or ')}.`,
      })
    }
    return next()
  }
}
