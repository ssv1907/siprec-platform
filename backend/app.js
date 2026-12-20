// backend/app.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express application factory (`createApp`) and call source adapter bootstrap (`registerAllSources`).
 * Configures proxy trust, CORS, JSON body parsing, `/api/health` DB liveness check,
 * domain API routers, and centralized HTTP error handling.
 */

import cors from 'cors'
import express from 'express'
import { query } from './core/db.js'
import { createLogger } from './core/logger.js'
import { readRateLimiter } from './core/rateLimit.js'
import { auditRouter } from './modules/audit/auditRoutes.js'
import { healthRouter } from './modules/audit/healthRoutes.js'
import { systemLogsRouter } from './modules/audit/systemLogsRoutes.js'
import { authRouter } from './modules/auth/authRoutes.js'
import { audioRouter } from './modules/calls/audioRoutes.js'
import { callsRouter } from './modules/calls/callsRoutes.js'
import { employeesRouter } from './modules/employees/employeesRoutes.js'
import { settingsRouter } from './modules/settings/settingsRoutes.js'
import { cmsSource } from './sources/cms/index.js'
import { cucmSource } from './sources/cucm/index.js'
import { registerSource } from './sources/registry.js'

const log = createLogger('APP-CORE')

/**
 * Registers all built-in telephony/conference source adapters (`cucm`, `cms`) in the source registry.
 *
 * @returns {void}
 */
export function registerAllSources() {
  registerSource('cucm', cucmSource)
  registerSource('cms', cmsSource)
}

/**
 * Instantiates and configures the Express HTTP application with all REST/SSE routers and error middleware.
 *
 * @returns {import('express').Express}
 */
export function createApp() {
  registerAllSources()

  const app = express()
  app.set('trust proxy', 1)
  app.use(cors())
  app.use(express.json({ limit: '2mb' }))

  app.get('/api/health', readRateLimiter, async (_req, res) => {
    try {
      await query('SELECT 1')
      return res.json({ status: 'ok', timestamp: new Date().toISOString() })
    } catch (err) {
      log.error('Healthcheck DB error:', err)
      return res.status(503).json({ status: 'degraded', error: 'Database unavailable' })
    }
  })

  app.use(healthRouter)
  app.use(authRouter)
  app.use(employeesRouter)
  app.use(callsRouter)
  app.use(audioRouter)
  app.use(auditRouter)
  app.use(systemLogsRouter)
  app.use(settingsRouter)

  // Centralized error handler masking 5xx internals while exposing 4xx validation messages
  app.use((/** @type {any} */ err, _req, res, _next) => {
    log.error('Unhandled API error:', err)

    const status = err.statusCode || err.status || 500
    return res.status(status).json({
      error: status >= 500 ? 'Internal server error.' : err.message,
    })
  })

  return app
}
