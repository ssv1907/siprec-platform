// backend/integrations/cucm-soap-transport.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Low-level Cisco Unified Communications Manager (CUCM) AXL SOAP/1.1 transport.
 * Wraps XML payloads in SOAP envelopes, parses AXL faults, and serializes write operations
 * with a mandatory cooldown to comply with CUCM AXL throttling limits.
 */

import { config } from '../core/config.js'
import { createLogger } from '../core/logger.js'
import { buildBasicAuthHeader, createXmlParser } from '../modules/siprec/xmlHelper.js'

const log = createLogger('CUCM-AXL')

const AXL_ENDPOINT = `https://${config.cucm.host}:8443/axl/`
const AXL_NS = `http://www.cisco.com/AXL/API/${config.cucm.axlVersion}`
const AUTH_HEADER = buildBasicAuthHeader(config.cucm.axlUser, config.cucm.axlPassword)
const AXL_WRITE_PAUSE_MS = 1000

const xmlParser = createXmlParser()

// Tail pointer of the sequential write promise chain
/** @type {Promise<unknown>} */
let writeQueueTail = Promise.resolve()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Enqueues a mutating AXL operation so writes execute strictly sequentially
 * with a 1-second cooldown (`AXL_WRITE_PAUSE_MS`) between requests to avoid CUCM rate-limit errors.
 *
 * @template T
 * @param {() => Promise<T>} taskFn - Async function executing an AXL write call.
 * @returns {Promise<T>}
 */

export function enqueueAxlWrite(taskFn) {
  const run = writeQueueTail.then(async () => {
    try {
      return await taskFn()
    } finally {
      await sleep(AXL_WRITE_PAUSE_MS)
    }
  })
  // Prevent an unhandled rejection on the tail from stalling subsequent queued tasks
  writeQueueTail = run.catch(() => {})
  return run
}

/**
 * Sends a SOAP/1.1 request to the CUCM AXL endpoint and extracts `<return>` from the response body.
 *
 * @param {string} method - AXL operation name (e.g., `'executeSQLQuery'`, `'updatePhone'`).
 * @param {string} innerXml - Serialized XML child elements for `<ns:${method}>`.
 * @returns {Promise<any>} Parsed content of `<ns:${method}Response><return>`.
 */

export async function sendAxlRequest(method, innerXml) {
  if (!config.cucm.host) {
    /** @type {Error & { statusCode?: number }} */
    const cfgErr = new Error('[CUCM-AXL] CUCM_HOST is not set in /opt/siprec-platform/.env')
    cfgErr.statusCode = 500
    throw cfgErr
  }

  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
    <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns="${AXL_NS}">
      <soapenv:Header/>
      <soapenv:Body>
        <ns:${method}>${innerXml}</ns:${method}>
      </soapenv:Body>
    </soapenv:Envelope>
    `

  log.debug(`POST ${AXL_ENDPOINT} (${method})`)

  const response = await fetch(AXL_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: `"CUCM:DB ver=${config.cucm.axlVersion} ${method}"`,
      Authorization: AUTH_HEADER,
    },
    body: envelope,
    signal: AbortSignal.timeout(15000),
  })

  const rawXml = await response.text()
  const parsed = xmlParser.parse(rawXml)
  const body = parsed?.Envelope?.Body

  if (!response.ok || body?.Fault) {
    const faultString = body?.Fault?.faultstring || `HTTP ${response.status}`
    const axlDetail = body?.Fault?.detail?.axlError
    const axlCode = axlDetail?.axlcode ? ` (code ${axlDetail.axlcode})` : ''
    const axlMsg = axlDetail?.axlmessage && axlDetail.axlmessage !== faultString ? `: ${axlDetail.axlmessage}` : ''
    const fullMessage = `CUCM AXL ${method}: ${faultString}${axlCode}${axlMsg}`

    log.error(fullMessage)
    /** @type {Error & { statusCode?: number }} */
    const err = new Error(fullMessage)
    err.statusCode = 502
    throw err
  }

  return body?.[`${method}Response`]?.return
}
