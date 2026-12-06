// frontend/public/js/api/client.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Frontend HTTP API client and JWT token persistence helper (`localStorage`).
 * Automatically attaches `Bearer` authorization headers, dispatches `auth:unauthorized` on HTTP 401,
 * parses JSON or text responses, and normalizes HTTP error payloads into `Error` instances.
 */

import { t } from '../i18n/index.js'

const TOKEN_STORAGE_KEY = 'siprec_ai_jwt'

/**
 * Retrieves the saved JWT access token from `localStorage`.
 *
 * @returns {string}
 */
export function getStoredToken() {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || ''
}

/**
 * Persists or clears the JWT access token in `localStorage`.
 *
 * @param {string} token - JWT string, or empty string to remove.
 * @returns {void}
 */
export function setStoredToken(token) {
  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token)
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY)
  }
}

/**
 * Executes an authenticated `fetch` request against the backend API.
 * Clears stored credentials and fires `auth:unauthorized` on `401` responses.
 *
 * @param {string} url - API endpoint path (e.g., `'/api/calls'`).
 * @param {RequestInit} [options={}] - Optional `fetch` init configuration.
 * @returns {Promise<any>} Parsed JSON object or raw response text.
 */
export async function apiRequest(url, options = {}) {
  const token = getStoredToken()
  /** @type {Record<string, string>} */
  const headers = {
    ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    .../** @type {Record<string, string>} */ (options.headers || {}),
  }

  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const response = await fetch(url, {
    ...options,
    headers,
  })

  if (response.status === 401) {
    setStoredToken('')
    window.dispatchEvent(new CustomEvent('auth:unauthorized'))
  }

  const contentType = response.headers.get('content-type') || ''
  const payload = contentType.includes('application/json') ? await response.json() : await response.text()

  if (!response.ok) {
    const message = typeof payload === 'object' && payload?.error ? payload.error : `${t('HTTP Error')} ${response.status}`
    throw new Error(message)
  }

  return payload
}
