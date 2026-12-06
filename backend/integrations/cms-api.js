// backend/integrations/cms-api.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Cisco Meeting Server (CMS) REST API client (port 445, XML over HTTPS).
 * Fetches virtual meeting rooms (`coSpaces`), active calls, call metadata, and participant lists.
 */

import { config } from '../core/config.js'
import { createLogger } from '../core/logger.js'
import { buildBasicAuthHeader, createXmlParser, toArray } from '../modules/siprec/xmlHelper.js'

const log = createLogger('CMS-API')

// CMS REST API defaults to port 445 (443 is reserved for Web Bridge / WebRTC)
const CMS_BASE_URL = `https://${config.cms.host}:445/api/v1`
const AUTH_HEADER = buildBasicAuthHeader(config.cms.apiUser, config.cms.apiPassword)

const xmlParser = createXmlParser()

/** Executes an authenticated `GET` request against the CMS XML API with a 10s timeout. */
async function cmsGet(endpointPath, queryParams = {}) {
  if (!config.cms.host) {
    throw new Error('[CMS-API] CMS_HOST is not set in /opt/siprec-platform/.env')
  }

  const url = new URL(`${CMS_BASE_URL}${endpointPath}`)
  for (const [key, val] of Object.entries(queryParams)) {
    if (val !== undefined && val !== null && val !== '') {
      url.searchParams.set(key, String(val))
    }
  }

  log.debug(`GET ${url.pathname}${url.search}`)

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/xml',
      Authorization: AUTH_HEADER,
    },
    signal: AbortSignal.timeout(10000),
  })

  const rawXml = await response.text()
  if (!response.ok) {
    log.error(`GET ${url.pathname} -> HTTP ${response.status}`, rawXml.slice(0, 300))
    throw new Error(`[CMS-API] GET ${url.pathname} -> HTTP ${response.status}: ${rawXml.slice(0, 300)}`)
  }

  return xmlParser.parse(rawXml)
}

/**
 * Fetches a paginated list of CMS virtual meeting rooms (`coSpaces`).
 *
 * @param {Object} [pagination={}]
 * @param {number} [pagination.limit=100] - Maximum records to return.
 * @param {number} [pagination.offset=0] - Pagination offset.
 * @returns {Promise<{ total: number, items: Array<{ id: string, name: string, uri: string, callId: string, secondaryUri: string }> }>}
 */
export async function fetchCoSpaces({ limit = 100, offset = 0 } = {}) {
  const parsed = await cmsGet('/coSpaces', { limit, offset })
  const total = Number(parsed?.coSpaces?.['@_total'] ?? 0)
  const items = toArray(parsed?.coSpaces?.coSpace).map((item) => ({
    id: item['@_id'] || '',
    name: item.name || '',
    uri: item.uri || '',
    callId: item.callId || '',
    secondaryUri: item.secondaryUri || '',
  }))

  return { total, items }
}

/**
 * Fetches currently active conferences/calls on CMS.
 *
 * @param {Object} [pagination={}]
 * @param {number} [pagination.limit=100] - Maximum records to return.
 * @param {number} [pagination.offset=0] - Pagination offset.
 * @returns {Promise<{ total: number, items: Array<{ id: string, name: string, coSpace: string, callType: string, numParticipants: number, callCorrelator: string }> }>}
 */
export async function fetchActiveCalls({ limit = 100, offset = 0 } = {}) {
  const parsed = await cmsGet('/calls', { limit, offset })
  const total = Number(parsed?.calls?.['@_total'] ?? 0)
  const items = toArray(parsed?.calls?.call).map((item) => ({
    id: item['@_id'] || '',
    name: item.name || '',
    coSpace: item.coSpace || '',
    callType: item.callType || '',
    numParticipants: Number(item.numParticipants ?? 0),
    callCorrelator: item.callCorrelator || '',
  }))

  return { total, items }
}

/**
 * Fetches detailed state and recording/streaming status for a specific CMS call.
 *
 * @param {string} callId - CMS call GUID.
 * @returns {Promise<{ id: string, name: string, coSpace: string, callType: string, numParticipants: number, durationSeconds: number, recording: string, streaming: string, callCorrelator: string }>}
 */
export async function fetchCallDetails(callId) {
  const parsed = await cmsGet(`/calls/${encodeURIComponent(callId)}`)
  const c = parsed?.call || {}
  return {
    id: c['@_id'] || callId,
    name: c.name || '',
    coSpace: c.coSpace || '',
    callType: c.callType || '',
    numParticipants: Number(c.numParticipants ?? 0),
    durationSeconds: Number(c.durationSeconds ?? 0),
    recording: c.recording || '',
    streaming: c.streaming || '',
    callCorrelator: c.callCorrelator || '',
  }
}

/**
 * Fetches participants connected to a specific CMS call.
 *
 * @param {string} callId - CMS call GUID.
 * @param {Object} [pagination={}]
 * @param {number} [pagination.limit=100] - Maximum records to return.
 * @param {number} [pagination.offset=0] - Pagination offset.
 * @returns {Promise<{ total: number, items: Array<{ id: string, name: string, uri: string, originalUri: string, call: string, state: string, direction: string, canMove: string }> }>}
 */
export async function fetchCallParticipants(callId, { limit = 100, offset = 0 } = {}) {
  const parsed = await cmsGet(`/calls/${encodeURIComponent(callId)}/participants`, { limit, offset })
  const total = Number(parsed?.participants?.['@_total'] ?? 0)
  const items = toArray(parsed?.participants?.participant).map((p) => ({
    id: p['@_id'] || '',
    name: p.name || '',
    uri: p.uri || '',
    originalUri: p.originalUri || '',
    call: p.call || callId,
    state: p.state || '',
    direction: p.direction || '',
    canMove: p.canMove || '',
  }))

  return { total, items }
}
