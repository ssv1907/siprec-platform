// frontend/routes/api-proxy.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Streaming HTTP/HTTPS reverse-proxy middleware forwarding frontend `/api/*`
 * traffic (including JSON requests, Range audio streams, and long-lived SSE event streams)
 * to the internal backend API server.
 */

import http from 'node:http'
import https from 'node:https'
import { Router } from 'express'
import { createLogger } from '../../backend/core/logger.js'

const log = createLogger('API-PROXY')

/**
 * Creates an Express router that streams incoming `/api/*` requests directly to `backendBaseUrl`
 * while preserving headers, query strings, `Range` headers, and SSE chunked responses.
 *
 * @param {string} backendBaseUrl - Base URL of the internal backend API (e.g., `'http://127.0.0.1:3000'`).
 * @returns {import('express').Router}
 */
export function createApiProxyRouter(backendBaseUrl) {
  const router = Router()
  const targetUrl = new URL(backendBaseUrl)
  const transport = targetUrl.protocol === 'https:' ? https : http

  router.use((req, res) => {
    const upstreamPath = `/api${req.url}`

    const headers = {
      ...req.headers,
      host: targetUrl.host,
      'x-forwarded-for': req.ip || req.socket.remoteAddress || '',
      'x-forwarded-proto': req.protocol,
    }

    const proxyReq = transport.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: upstreamPath,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.status(proxyRes.statusCode || 502)
        for (const [key, value] of Object.entries(proxyRes.headers)) {
          if (value !== undefined) {
            res.setHeader(key, value)
          }
        }
        proxyRes.pipe(res)
      },
    )

    proxyReq.on('error', (err) => {
      log.error('Error connecting to backend:', err.message)
      if (!res.headersSent) {
        res.status(502).json({ error: 'API server temporarily unavailable' })
      }
    })

    req.pipe(proxyReq)
  })

  return router
}
