// backend/core/httpClient.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Low-level HTTP/HTTPS client for long-running AI inference requests
 * (e.g., Whisper transcription or LLM generation) that exceed standard `fetch` timeouts.
 */

import http from 'node:http'
import https from 'node:https'

/**
 * Sends a `POST` request with a pre-built `Buffer` payload and parses a JSON response.
 * Built directly on Node's `http`/`https` modules to support multi-minute/hour timeouts
 * without Undici's default `headersTimeout` / `bodyTimeout` limits.
 *
 * @param {string} targetUrl - Full endpoint URL (`http://` or `https://`).
 * @param {Object} options
 * @param {Record<string, string|number>} [options.headers={}] - Additional HTTP headers (e.g., `Content-Type`, `Authorization`).
 * @param {Buffer} options.bodyBuffer - Raw request payload (used to compute exact `Content-Length`).
 * @param {number} [options.timeoutMs=3_600_000] - Socket inactivity timeout in milliseconds (defaults to 1 hour).
 * @returns {Promise<any>} Parsed JSON response body.
 */
export function postJsonLongRunning(targetUrl, { headers = {}, bodyBuffer, timeoutMs = 3_600_000 }) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl)
    const transport = parsedUrl.protocol === 'https:' ? https : http

    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: {
          'Content-Length': bodyBuffer.length,
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode || 500

          if (status < 200 || status >= 300) {
            return reject(new Error(`HTTP ${status}: ${rawBody.slice(0, 300)}`))
          }
          try {
            resolve(JSON.parse(rawBody))
          } catch (err) {
            reject(new Error(`Error parsing JSON response (${err.message}): ${rawBody.slice(0, 200)}`))
          }
        })
      },
    )

    // Destroy the socket if no data is received within the allowed inference window
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout waiting for response from ${targetUrl} (${Math.round(timeoutMs / 1000)}s)`))
    })

    req.on('error', (err) => reject(err))
    req.write(bodyBuffer)
    req.end()
  })
}
