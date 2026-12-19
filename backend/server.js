// backend/server.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview HTTP API server entrypoint (`backend/server.js`).
 * Initializes TLS trust store, mounts the Express application on `config.api.host:config.api.port`,
 * and coordinates graceful HTTP/SSE socket draining and PostgreSQL pool shutdown on `SIGINT`/`SIGTERM`.
 */

import './core/tls.js'
import { createApp } from './app.js'
import { config } from './core/config.js'
import { closePool } from './core/db.js'
import { createLogger } from './core/logger.js'

const log = createLogger('API-SERVER')
const app = createApp()

const server = app.listen(config.api.port, config.api.host, () => {
  log.info(`Express API started on http://${config.api.host}:${config.api.port}`)
})

let shuttingDown = false

/**
 * Gracefully stops accepting new HTTP connections, closes active sockets (including open SSE streams),
 * drains the PostgreSQL connection pool, and exits within a 3-second hard timeout.
 *
 * @param {string} signal - OS termination signal name (`'SIGINT'` or `'SIGTERM'`).
 * @returns {Promise<void>}
 */
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log.info(`Received signal ${signal}, shutting down Express API...`)

  // Absolute hard-exit safeguard (3s) so hung DB/SSE handles can never stall systemd restart
  const hardExitTimer = setTimeout(() => {
    process.exit(0)
  }, 3000)
  hardExitTimer.unref()

  server.close(async () => {
    await Promise.race([closePool().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1500))])
    clearTimeout(hardExitTimer)
    process.exit(0)
  })
  server.closeAllConnections?.()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
