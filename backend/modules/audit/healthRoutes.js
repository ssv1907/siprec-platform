// backend/modules/audit/healthRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router providing live infrastructure health checks for PostgreSQL,
 * SIPREC telephony services (Drachtio + FreeSWITCH ESL), and local AI inference servers (Whisper + Llama).
 */

import net from 'node:net'
import { Router } from 'express'
import { config } from '../../core/config.js'
import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { mutationRateLimiter } from '../../core/rateLimit.js'
import { requireAuth } from '../auth/authMiddleware.js'
import { countFilteredCalls } from '../calls/callsListQueries.js'
import { countPendingProcessingJobs } from '../worker/queueQueries.js'

const log = createLogger('HEALTH')

/** Express router for `/api/health/*`. */
export const healthRouter = Router()

/** Probes a TCP port and resolves `true` on connect or `false` on timeout/error. */
function checkTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false

    const finish = (isOk) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(isOk)
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    socket.connect(port, host)
  })
}

/** Probes candidate HTTP paths in order and returns `true` if any responds with status < 500. */
async function checkHttpEndpoint(baseUrl, paths = ['/health', '/']) {
  for (const suffix of paths) {
    try {
      const res = await fetch(`${baseUrl}${suffix}`, {
        signal: AbortSignal.timeout(1500),
      })
      if (res.status < 500) {
        return true
      }
    } catch {
      // Ignore connection errors and try the next fallback path
    }
  }
  return false
}

/**
 * `GET /api/health/detailed`
 * Probes all core subsystems in parallel and returns status flags (`'ok' | 'degraded' | 'down'`),
 * human-readable diagnostics, pending worker job count, and active call count scoped to `req.user`.
 */
healthRouter.get('/api/health/detailed', mutationRateLimiter, requireAuth, async (req, res) => {
  const services = {
    db: 'down',
    siprec: 'down',
    whisper: 'down',
    llama: 'down',
  }

  const details = {
    db: 'PostgreSQL is unavailable',
    siprec: 'Drachtio / FreeSWITCH are unavailable',
    whisper: 'whisper-server is unavailable',
    llama: 'llama-server is unavailable',
  }

  let queuePending = 0
  let activeCalls = 0

  try {
    await query('SELECT 1')
    ;[queuePending, activeCalls] = await Promise.all([countPendingProcessingJobs(), countFilteredCalls({ user: req.user, scope: 'active' })])
    services.db = 'ok'
    details.db = 'PostgreSQL 18: active'
  } catch (err) {
    log.warn('Error checking PostgreSQL in /api/health/detailed:', err.message)
  }

  // Probe telephony TCP sockets and AI HTTP endpoints concurrently
  const [drachtioOk, freeswitchOk, whisperOk, llamaOk] = await Promise.all([
    checkTcpPort(config.drachtio.host, config.drachtio.port),
    checkTcpPort(config.freeswitch.eslHost, config.freeswitch.eslPort),
    checkHttpEndpoint(config.ai.whisperUrl, ['/health', '/']),
    checkHttpEndpoint(config.ai.llamaUrl, ['/health', '/v1/models', '/']),
  ])

  if (drachtioOk && freeswitchOk) {
    services.siprec = 'ok'
    details.siprec = 'Drachtio and FreeSWITCH are active'
  } else if (drachtioOk || freeswitchOk) {
    services.siprec = 'degraded'
    details.siprec = `Partial operation: Drachtio=${drachtioOk ? 'OK' : 'NOT'}, FreeSWITCH=${freeswitchOk ? 'OK' : 'NOT'}`
  }

  if (whisperOk) {
    services.whisper = 'ok'
    details.whisper = 'whisper-server is active'
  }

  if (llamaOk) {
    services.llama = 'ok'
    details.llama = 'llama-server is active'
  }

  return res.json({
    timestamp: new Date().toISOString(),
    services,
    details,
    queuePending,
    activeCalls,
  })
})
