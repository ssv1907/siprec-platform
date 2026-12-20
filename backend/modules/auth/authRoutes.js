// backend/modules/auth/authRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router for Active Directory login, session introspection (`/api/auth/*`),
 * and role-scoped platform user provisioning and RBAC management (`/api/users/*`).
 */

import { Router } from 'express'
import { loginRateLimiter, mutationRateLimiter, readRateLimiter } from '../../core/rateLimit.js'
import { requireAuth, requireRole } from './authMiddleware.js'
import { ALLOWED_ROLES, loginWithActiveDirectory, searchDirectoryUsers } from './authService.js'
import { createRateLimiter } from './rateLimiter.js'
import { deletePlatformUser, listPlatformUsers, provisionPlatformUser, updatePlatformUser } from './userManagementService.js'

/** Express router for `/api/auth/*` and `/api/users/*`. */
export const authRouter = Router()

// Limit failed AD login attempts to 10 per 60s per (IP + login) pair
const loginLimiter = createRateLimiter({ windowMs: 60_000, maxAttempts: 10 })

/**
 * `POST /api/auth/login`
 * Authenticates a user against Active Directory with per-(IP, login) rate limiting
 * and returns a signed JWT session payload.
 *
 * Body JSON: `{ login: string, password: string }`
 */
authRouter.post('/api/auth/login', loginRateLimiter, async (req, res, next) => {
  try {
    const { login, password } = req.body || {}
    if (typeof login !== 'string' || typeof password !== 'string' || !login.trim() || !password) {
      return res.status(400).json({ error: 'Please provide Active Directory login (or email) and password.' })
    }

    const rateKey = `${req.ip || 'unknown'}:${login.trim().toLowerCase()}`
    const rateCheck = loginLimiter.check(rateKey)
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec))
      return res.status(429).json({
        error: `Too many login attempts. Please try again in ${rateCheck.retryAfterSec} seconds.`,
      })
    }

    const session = await loginWithActiveDirectory({
      login,
      password,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    loginLimiter.reset(rateKey)
    return res.json(session)
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/auth/me`
 * Returns the currently authenticated user profile from `req.user`.
 */
authRouter.get('/api/auth/me', readRateLimiter, requireAuth, (req, res) => {
  res.json({ user: req.user })
})

/**
 * `GET /api/users/ad-search`
 * Searches Active Directory users for admin/supervisor provisioning (minimum 2 characters in `?q=`).
 */
authRouter.get('/api/users/ad-search', mutationRateLimiter, requireAuth, requireRole('admin', 'supervisor'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim()
    if (q.length < 2) {
      return res.json({ users: [] })
    }
    const users = await searchDirectoryUsers(q)
    return res.json({ users })
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/users`
 * Lists provisioned platform users visible to the caller (`admin` -> all; `supervisor` -> self + subordinates).
 */
authRouter.get('/api/users', readRateLimiter, requireAuth, requireRole('admin', 'supervisor'), async (req, res, next) => {
  try {
    const users = await listPlatformUsers(req.user)
    return res.json({ users })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/users`
 * Provisions a new platform user (`admin` -> `supervisor`/`admin`; `supervisor` -> `controller`).
 *
 * Body JSON: `{ username: string, email?: string, fullName?: string, role: string, supervisorId?: number|null }`
 */
authRouter.post('/api/users', mutationRateLimiter, requireAuth, requireRole('admin', 'supervisor'), async (req, res, next) => {
  try {
    const { username, email, fullName, role, supervisorId = null } = req.body || {}
    if (typeof username !== 'string' || !username.trim() || !ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Please provide username and a valid role (admin, supervisor, controller).' })
    }

    const user = await provisionPlatformUser({
      username,
      email,
      fullName,
      role,
      supervisorId,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ user })
  } catch (err) {
    return next(err)
  }
})

/**
 * `PATCH /api/users/:id`
 * Updates a platform user's `role`, `isActive` flag, or `supervisorId`.
 */
authRouter.patch('/api/users/:id', mutationRateLimiter, requireAuth, requireRole('admin', 'supervisor'), async (req, res, next) => {
  try {
    const targetId = Number(req.params.id)
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Invalid user ID.' })
    }

    const { role, isActive, supervisorId } = req.body || {}
    if (role !== undefined && !ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Invalid role.' })
    }
    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive field must be a boolean value.' })
    }

    const user = await updatePlatformUser({
      targetId,
      role,
      isActive,
      supervisorId,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ user })
  } catch (err) {
    return next(err)
  }
})

/**
 * `DELETE /api/users/:id`
 * Deletes a platform user account by ID (`admin` -> any except last admin; `supervisor` -> own controllers).
 */
authRouter.delete('/api/users/:id', mutationRateLimiter, requireAuth, requireRole('admin', 'supervisor'), async (req, res, next) => {
  try {
    const targetId = Number(req.params.id)
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Invalid user ID.' })
    }

    const deleted = await deletePlatformUser({
      targetId,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ deleted })
  } catch (err) {
    return next(err)
  }
})

