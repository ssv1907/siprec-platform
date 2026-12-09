// backend/modules/siprec/cmeGatewayCache.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory lookup cache mapping Cisco CME / IOS-XE voice gateway IP addresses
 * to their configured E.164/DID `dialplan-pattern` prefixes (`cme_gateways` table).
 * Refreshes every 60 seconds and expands short internal CME extension numbers (e.g. `334` -> `0133334`).
 */

import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'

const log = createLogger('CME-GW-CACHE')
const REFRESH_INTERVAL_MS = 60_000

/** @type {Map<string, { gatewayIp: string, dialplanPrefix: string, extensionLen: number }>} */
let gatewayMap = new Map()
let lastLoadedAt = 0
/** @type {Promise<void>|null} */
let refreshInFlight = null

/**
 * Replaces the in-memory CME gateway prefix map from database rows.
 *
 * @param {Array<{ gateway_ip?: string, dialplan_prefix?: string, extension_len?: number, is_active?: boolean }>} rows
 * @returns {void}
 */
export function setCmeGatewayCache(rows) {
  /** @type {Map<string, { gatewayIp: string, dialplanPrefix: string, extensionLen: number }>} */
  const next = new Map()
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row?.is_active === false) continue
      const ip = String(row?.gateway_ip || '').trim()
      const prefix = String(row?.dialplan_prefix || '').trim()
      const extLen = Number(row?.extension_len || 3)
      if (!ip || !prefix) continue
      next.set(ip, {
        gatewayIp: ip,
        dialplanPrefix: prefix,
        extensionLen: Number.isFinite(extLen) ? extLen : 3,
      })
    }
  }
  gatewayMap = next
  lastLoadedAt = Date.now()
}

/**
 * Refreshes the cached CME gateway prefix table from PostgreSQL (`cme_gateways`).
 *
 * @param {boolean} [force=false] - Bypass the 60s TTL and force an immediate DB read.
 * @returns {Promise<void>}
 */
export async function refreshCmeGatewayCache(force = false) {
  if (!force && Date.now() - lastLoadedAt < REFRESH_INTERVAL_MS) return
  if (refreshInFlight) return refreshInFlight

  refreshInFlight = (async () => {
    try {
      const res = await query(`SELECT gateway_ip, dialplan_prefix, extension_len, is_active FROM cme_gateways WHERE is_active = TRUE`)
      setCmeGatewayCache(res.rows)
    } catch (err) {
      log.warn('Failed to refresh CME gateway cache:', err.message)
      lastLoadedAt = Date.now()
    } finally {
      refreshInFlight = null
    }
  })()

  return refreshInFlight
}

/**
 * Extracts the IPv4 address of the originating Cisco gateway from SIP `Call-ID` (`...@10.64.60.178`)
 * or `From` header URI.
 *
 * @param {string} sipCallId
 * @param {string} [fromHeader='']
 * @returns {string}
 */
export function extractGatewayIp(sipCallId, fromHeader = '') {
  const callIdMatch = String(sipCallId || '').match(/@(\d{1,3}(?:\.\d{1,3}){3})/)
  if (callIdMatch?.at(1)) return callIdMatch.at(1) || ''
  const fromMatch = String(fromHeader || '').match(/(?:@|sip:)(\d{1,3}(?:\.\d{1,3}){3})/)
  return fromMatch?.at(1) || ''
}

/**
 * Expands a short internal CME extension number with the configured `dialplan_prefix`
 * for `gatewayIp` when the digit length matches `extensionLen`.
 *
 * @param {string} rawDn - Participant directory number (e.g. `'334'`).
 * @param {string} gatewayIp - Originating CME gateway IPv4 address (e.g. `'10.64.60.178'`).
 * @returns {string}
 */
export function expandCmeExtensionDn(rawDn, gatewayIp) {
  if (Date.now() - lastLoadedAt >= REFRESH_INTERVAL_MS) {
    refreshCmeGatewayCache(false).catch(() => {})
  }

  const dn = String(rawDn || '').trim()
  const ip = String(gatewayIp || '').trim()
  if (!dn || !ip) return dn

  const rule = gatewayMap.get(ip)
  if (!rule) return dn

  const digitsOnly = dn.replace(/\D/g, '')
  if (digitsOnly.length === rule.extensionLen && digitsOnly === dn) {
    return `${rule.dialplanPrefix}${digitsOnly}`
  }

  return dn
}
