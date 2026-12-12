// backend/modules/siprec/siprecCorrelation.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Header and SIPREC XML correlation helpers for deriving session keys and leg labels.
 */

import { createLogger } from '../../core/logger.js'

const log = createLogger('SIPREC-REGISTRY')

function extractFromHeader(req) {
  return req.headers?.from || ''
}

function extractRefci(fromHeader) {
  const m = /x-refci=ci?(\d+)/i.exec(fromHeader || '')
  return m ? m.at(1) : null
}

function extractXSessionId(fromHeader) {
  const m = /x-sessionid=([^;>\s]+)/i.exec(fromHeader || '')
  return m ? m.at(1) : null
}

function extractSipSessionIdFromMetadata(req) {
  const bodyStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '')
  const m = /<sipSessionID>([^<]+)<\/sipSessionID>/i.exec(bodyStr)
  return m ? m.at(1) : null
}

/**
 * Derives the primary session correlation key from Cisco BiB headers (`x-refci`, `x-sessionid`)
 * or RFC 7865 XML `<session>` / `<sipSessionID>` identifiers.
 *
 * @param {Object} req - Incoming SIP `INVITE` request.
 * @param {Object} metadata - Parsed SIPREC metadata.
 * @param {string} sipCallId - SIP `Call-ID` header fallback.
 * @returns {string|null}
 */
export function deriveSessionKey(req, metadata, sipCallId) {
  const fromHeader = extractFromHeader(req)
  const refci = extractRefci(fromHeader)
  const xSessionId = extractXSessionId(fromHeader)
  const sipSessionId = extractSipSessionIdFromMetadata(req)

  log.info(`Group keys: x-refci=${refci}, x-sessionid=${xSessionId}, metadata.sessionId=${metadata.sessionId}, sipSessionID=${sipSessionId}, bridgeId=${metadata.bridgeId || 'none'}, dialogCallId=${sipCallId}`)

  return refci || xSessionId || metadata.sessionId || sipSessionId || null
}

/**
 * Resolves the directional leg label (`'nearend'`, `'farend'`, or fallback) from `From` header markers.
 *
 * @param {Object} req - Incoming SIP `INVITE` request.
 * @param {Object} metadata - Parsed SIPREC metadata.
 * @returns {string}
 */
export function deriveLegLabel(req, metadata) {
  const fromHeader = extractFromHeader(req)
  if (/\bx-nearend\b/i.test(fromHeader)) return 'nearend'
  if (/\bx-farend\b/i.test(fromHeader)) return 'farend'
  return metadata.streamLeg || 'unknown'
}
