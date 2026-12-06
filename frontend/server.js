// frontend/server.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Frontend Express SSR & reverse-proxy server (`frontend/server.js`).
 * Loads environment variables from `/opt/siprec-platform/.env`, configures the Eta HTML
 * view engine, serves static assets from `frontend/public`, proxies `/api/*` requests
 * to the internal backend API, and renders web UI pages.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Eta } from 'eta'
import express from 'express'
import { createLogger } from '../backend/core/logger.js'
import { createApiProxyRouter } from './routes/api-proxy.js'
import { createPagesRouter } from './routes/pages.js'

try {
  process.loadEnvFile('/opt/siprec-platform/.env')
} catch (/** @type {any} */ err) {
  if (err?.code !== 'ENOENT') {
    throw err
  }
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const log = createLogger('FRONTEND')
const FRONTEND_HOST = process.env.FRONTEND_HOST?.trim() || '0.0.0.0'
const FRONTEND_PORT = Number(process.env.FRONTEND_PORT?.trim() || 8080)
const API_HOST = process.env.API_HOST?.trim() || '127.0.0.1'
const API_PORT = Number(process.env.API_PORT?.trim() || 3000)
const BACKEND_INTERNAL_URL = (process.env.BACKEND_INTERNAL_URL?.trim() || `http://${API_HOST}:${API_PORT}`).replace(/\/+$/, '')

const app = express()
app.disable('x-powered-by')

const eta = new Eta({
  views: path.join(__dirname, 'views'),
  cache: process.env.NODE_ENV === 'production',
})

// Register Eta template engine for `.html` views
app.engine('html', (filePath, options, callback) => {
  try {
    const relativeTemplate = path.relative(path.join(__dirname, 'views'), filePath)
    const rendered = eta.render(relativeTemplate, options)
    callback(null, rendered)
  } catch (err) {
    callback(err)
  }
})
app.set('views', path.join(__dirname, 'views'))
app.set('view engine', 'html')

app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }))

app.use('/api', createApiProxyRouter(BACKEND_INTERNAL_URL))

app.use('/', createPagesRouter())

app.listen(FRONTEND_PORT, FRONTEND_HOST, () => {
  log.info(`Web interface started at http://${FRONTEND_HOST}:${FRONTEND_PORT} -> API: ${BACKEND_INTERNAL_URL}`)
})
