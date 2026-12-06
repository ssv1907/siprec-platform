// backend/modules/audit/systemLogsRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Admin-only Express router for inspecting and acknowledging aggregated system error logs.
 */

import { Router } from 'express'
import { requireAuth, requireRole } from '../auth/authMiddleware.js'
import { acknowledgeAllSystemErrors, collectSystemErrorLogs } from './systemLogsService.js'

/** Express router for `/api/system/error-logs*`. */
export const systemLogsRouter = Router()

/**
 * `GET /api/system/error-logs`
 * Returns the latest snapshot of unacknowledged system/journal error logs (admin only).
 *
 * Query parameters:
 * - `refresh` (`'1'` optional): Bypasses the in-memory cache and forces a fresh log scan.
 */
systemLogsRouter.get('/api/system/error-logs', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const forceRefresh = req.query.refresh === '1'
    const snapshot = await collectSystemErrorLogs({ forceRefresh })
    return res.json(snapshot)
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/system/error-logs/acknowledge`
 * Marks all current system error logs as acknowledged by the authenticated admin and returns the updated snapshot.
 */
systemLogsRouter.post('/api/system/error-logs/acknowledge', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const snapshot = await acknowledgeAllSystemErrors(req.user)
    return res.json(snapshot)
  } catch (err) {
    return next(err)
  }
})
