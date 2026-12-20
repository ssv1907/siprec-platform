// backend/modules/audit/systemLogsRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Admin-only Express router for inspecting, streaming in real time via SSE,
 * acknowledging aggregated system error logs, and tracing per-call journald logs.
 */

import { Router } from 'express'
import { mutationRateLimiter, readRateLimiter } from '../../core/rateLimit.js'
import { requireAuth, requireRole } from '../auth/authMiddleware.js'
import { traceCallSystemLogs } from './callTraceService.js'
import { acknowledgeAllSystemErrors, collectSystemErrorLogs } from './systemLogsService.js'
import { subscribeSystemLogsStream } from './systemLogsStreamService.js'

/** Express router for `/api/system/error-logs*`. */
export const systemLogsRouter = Router()

/** Allows EventSource clients passing `?token=<jwt>` to authenticate through `requireAuth`. */
function attachQueryToken(req, _res, next) {
  if (!req.headers.authorization && typeof req.query?.token === 'string' && req.query.token.trim()) {
    req.headers.authorization = `Bearer ${req.query.token.trim()}`
  }
  return next()
}

/**
 * `GET /api/system/error-logs`
 * Returns the latest snapshot of unacknowledged system/journal error logs (admin only).
 */
systemLogsRouter.get('/api/system/error-logs', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const forceRefresh = req.query.refresh === '1'
    const snapshot = await collectSystemErrorLogs({ forceRefresh })
    return res.json(snapshot)
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/system/error-logs/stream`
 * Real-time Server-Sent Events (SSE) stream pushing live `journalctl -f` log entries and service states.
 */
systemLogsRouter.get('/api/system/error-logs/stream', readRateLimiter, attachQueryToken, requireAuth, requireRole('admin'), (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders?.()

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`)

  const heartbeat = setInterval(() => {
    res.write(': ping\n\n')
  }, 15_000)
  heartbeat.unref()

  const unsubscribe = subscribeSystemLogsStream((eventName, payload) => {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
  })

  req.on('close', () => {
    clearInterval(heartbeat)
    unsubscribe()
  })
})

/**
 * `GET /api/system/error-logs/call/:callId`
 * Collects chronological, non-deduplicated journald logs for a specific call ID across all services.
 */
systemLogsRouter.get('/api/system/error-logs/call/:callId', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const callId = Number(req.params.callId)
    if (!Number.isInteger(callId) || callId <= 0) {
      return res.status(400).json({ error: 'Invalid call ID' })
    }
    const trace = await traceCallSystemLogs(callId)
    if (!trace) {
      return res.status(404).json({ error: `Call #${callId} not found` })
    }
    return res.json(trace)
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/system/error-logs/acknowledge`
 * Marks all current system error logs as acknowledged by the authenticated admin and returns the updated snapshot.
 */
systemLogsRouter.post('/api/system/error-logs/acknowledge', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const snapshot = await acknowledgeAllSystemErrors(req.user)
    return res.json(snapshot)
  } catch (err) {
    return next(err)
  }
})


