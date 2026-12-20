// backend/modules/audit/auditRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router exposing paginated read access to security and system audit logs.
 * Restricted to `admin` and `controller` roles.
 */

import { Router } from 'express'
import { query } from '../../core/db.js'
import { readRateLimiter } from '../../core/rateLimit.js'
import { requireAuth, requireRole } from '../auth/authMiddleware.js'

/** Express router for `/api/audit-logs`. */
export const auditRouter = Router()

/**
 * `GET /api/audit-logs`
 * Returns paginated audit log entries ordered newest-first, with optional case-insensitive search.
 *
 * Query parameters:
 * - `limit` (number, 1..200, default `100`): Page size.
 * - `offset` (number, >= 0, default `0`): Pagination offset.
 * - `search` (string, optional): Substring filter matched against `username`, `action`, and `target_id`.
 *
 * Response JSON: `{ logs: Object[], total: number, limit: number, offset: number }`
 */
auditRouter.get('/api/audit-logs', readRateLimiter, requireAuth, requireRole('admin', 'controller'), async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, Number(req.query?.limit || 100)))
    const offset = Math.max(0, Number(req.query?.offset || 0))
    const search = typeof req.query?.search === 'string' ? req.query.search.trim() : ''

    /** @type {any[]} */
    const params = []
    /** @type {string[]} */
    const conditions = []

    if (search) {
      params.push(`%${search}%`)
      const idx = params.length
      conditions.push(`(username ILIKE $${idx} OR action ILIKE $${idx} OR COALESCE(target_id, '') ILIKE $${idx})`)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

    const countRes = await query(`SELECT COUNT(*)::int AS total FROM audit_logs ${whereClause}`, params)
    const total = countRes.rows.at(0)?.total ?? 0

    params.push(limit, offset)
    const result = await query(
      `
      SELECT id, user_id, username, action, target_type, target_id, ip_address, details, created_at
      FROM audit_logs
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
      `,
      params,
    )

    return res.json({ logs: result.rows, total, limit, offset })
  } catch (err) {
    return next(err)
  }
})
