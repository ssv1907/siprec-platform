// backend/modules/calls/callsRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router for call records and real-time Server-Sent Events (SSE).
 * Bridges PostgreSQL `LISTEN call_state_changed` notifications to connected UI clients
 * and exposes filtered call listing and single-call detail endpoints.
 */

import { EventEmitter } from 'node:events'
import { Router } from 'express'
import { logAudit } from '../../core/audit.js'
import { pool } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { requireAudioAuth, requireAuth } from '../auth/authMiddleware.js'
import { getCallDetailsById, searchCalls } from './callsService.js'

const log = createLogger('CALLS-API')

/** Express router for `/api/calls*`. */
export const callsRouter = Router()

const ALLOWED_SCOPES = new Set(['active', 'archive'])
const ALLOWED_CALL_TYPES = new Set(['1on1', 'conference', 'adhoc'])
const ALLOWED_CALL_STATUSES = new Set(['recording', 'queued', 'processing', 'completed', 'failed', 'deduplicated'])
const ALLOWED_SORT_FIELDS = new Set(['id', 'startedAt', 'durationSec', 'status', 'callType', 'audioSizeBytes'])
const ALLOWED_SORT_DIRS = new Set(['asc', 'desc'])

const callStateBus = new EventEmitter()
callStateBus.setMaxListeners(0)

/** @type {import('pg').PoolClient|null} */
let listenerClient = null
/** @type {Promise<void>|null} */
let listenerConnecting = null
/** @type {NodeJS.Timeout|null} */
let reconnectTimer = null

function scheduleListenerReconnect() {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    ensureCallStateListener().catch(() => {})
  }, 3000)
  reconnectTimer.unref?.()
}

/** Lazily opens a dedicated pooled connection executing `LISTEN call_state_changed` with auto-reconnect. */
async function ensureCallStateListener() {
  if (listenerClient) return
  if (listenerConnecting) return listenerConnecting

  listenerConnecting = (async () => {
    /** @type {import('pg').PoolClient|null} */
    let client = null
    try {
      client = await pool.connect()
      await client.query('LISTEN call_state_changed')

      client.on('notification', (msg) => {
        if (msg.channel === 'call_state_changed' && msg.payload) {
          callStateBus.emit('change', msg.payload)
        }
      })

      client.on('error', (err) => {
        log.warn('Error connecting to PostgreSQL LISTEN call_state_changed:', err.message)
        if (listenerClient === client) {
          listenerClient = null
        }
        try {
          client?.release(true)
        } catch {
          // Ignore release errors on broken socket
        }
        if (callStateBus.listenerCount('change') > 0) {
          scheduleListenerReconnect()
        }
      })

      listenerClient = client
    } catch (err) {
      if (client) {
        try {
          client.release(true)
        } catch {
          // Ignore release errors on failed initial connect
        }
      }
      log.error('Failed to start PostgreSQL LISTEN call_state_changed:', err.message)
      if (callStateBus.listenerCount('change') > 0) {
        scheduleListenerReconnect()
      }
      throw err
    } finally {
      listenerConnecting = null
    }
  })()

  return listenerConnecting
}

/**
 * `GET /api/calls/stream`
 * Opens an SSE stream pushing `call_state_changed` events from PostgreSQL `NOTIFY`
 * with 20-second comment heartbeats (`: ping`) to keep reverse proxies alive.
 */
callsRouter.get('/api/calls/stream', requireAudioAuth, async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders?.()

  /** @type {NodeJS.Timeout|null} */
  let keepAliveTimer = null
  let cleaned = false

  const onCallChange = (payload) => {
    if (!res.writableEnded) {
      res.write(`event: call_state_changed\ndata: ${JSON.stringify(payload)}\n\n`)
    }
  }

  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer)
      keepAliveTimer = null
    }
    callStateBus.off('change', onCallChange)
  }

  req.on('close', cleanup)
  res.on('close', cleanup)

  try {
    callStateBus.on('change', onCallChange)
    await ensureCallStateListener()

    if (!res.writableEnded) {
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, timestamp: new Date().toISOString() })}\n\n`)
    }

    keepAliveTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': ping\n\n')
      }
    }, 20000)
  } catch (err) {
    log.error('Failed to open SSE stream for calls:', err)
    cleanup()
    if (!res.writableEnded) {
      res.status(500).end()
    }
  }
})

/**
 * `GET /api/calls`
 * Returns a paginated, sorted list of calls filtered by query parameters and scoped to `req.user` ACL.
 *
 * Query parameters: `q`, `scope` (`active|archive`), `callType` (`1on1|conference|adhoc`),
 * `status` (single or CSV), `employeeId`, `sortBy`, `sortDir` (`asc|desc`), `limit` (1..100), `offset`.
 */
callsRouter.get('/api/calls', requireAuth, async (req, res, next) => {
  try {
    const search = typeof req.query?.q === 'string' ? req.query.q.trim() : ''
    const scope = typeof req.query?.scope === 'string' ? req.query.scope.trim() : ''
    const callType = typeof req.query?.callType === 'string' ? req.query.callType.trim() : ''
    const status = typeof req.query?.status === 'string' ? req.query.status.trim() : ''
    const sortBy = typeof req.query?.sortBy === 'string' ? req.query.sortBy.trim() : 'startedAt'
    const sortDir = typeof req.query?.sortDir === 'string' ? req.query.sortDir.trim().toLowerCase() : 'desc'

    if (scope && !ALLOWED_SCOPES.has(scope)) {
      return res.status(400).json({ error: 'Invalid scope parameter (expected active or archive).' })
    }
    if (callType && !ALLOWED_CALL_TYPES.has(callType)) {
      return res.status(400).json({ error: 'Invalid callType parameter (expected 1on1 or conference).' })
    }
    if (status) {
      const statusList = status
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (statusList.length === 0 || statusList.some((s) => !ALLOWED_CALL_STATUSES.has(s))) {
        return res.status(400).json({ error: 'Invalid status parameter.' })
      }
    }
    if (!ALLOWED_SORT_FIELDS.has(sortBy)) {
      return res.status(400).json({ error: 'Invalid sortBy parameter.' })
    }
    if (!ALLOWED_SORT_DIRS.has(sortDir)) {
      return res.status(400).json({ error: 'Invalid sortDir parameter (expected asc or desc).' })
    }

    let employeeId = null
    if (req.query?.employeeId !== undefined && req.query.employeeId !== '') {
      employeeId = Number(req.query.employeeId)
      if (!Number.isInteger(employeeId) || employeeId <= 0) {
        return res.status(400).json({ error: 'Invalid employeeId parameter.' })
      }
    }

    const rawLimit = req.query?.limit !== undefined ? Number(req.query.limit) : 30
    const rawOffset = req.query?.offset !== undefined ? Number(req.query.offset) : 0

    if (!Number.isInteger(rawLimit) || rawLimit < 1) {
      return res.status(400).json({ error: 'Invalid limit parameter.' })
    }
    if (!Number.isInteger(rawOffset) || rawOffset < 0) {
      return res.status(400).json({ error: 'Invalid offset parameter.' })
    }

    const limit = Math.min(100, rawLimit)
    const offset = rawOffset

    const data = await searchCalls({
      user: req.user,
      scope: scope || null,
      search,
      callType,
      status,
      employeeId,
      sortBy,
      sortDir,
      limit,
      offset,
    })

    return res.json(data)
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/calls/:id`
 * Returns full metadata, participants, and transcript segments for an ACL-accessible call,
 * recording a `calls.viewed` audit event.
 */
callsRouter.get('/api/calls/:id', requireAuth, async (req, res, next) => {
  try {
    const callId = Number(req.params.id)
    if (!Number.isInteger(callId) || callId <= 0) {
      return res.status(400).json({ error: 'Invalid call ID.' })
    }

    const details = await getCallDetailsById({ callId, user: req.user })
    if (!details) {
      return res.status(404).json({ error: 'Call record not found or inaccessible.' })
    }

    await logAudit({
      userId: req.user.id,
      username: req.user.username,
      action: 'calls.viewed',
      targetType: 'call',
      targetId: callId,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json(details)
  } catch (err) {
    return next(err)
  }
})
