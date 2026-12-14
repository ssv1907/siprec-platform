// backend/modules/siprec/cucmBridgeCache.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory lookup cache of CUCM Conference Bridge and SIP Trunk devices.
 * Loaded from `platform_settings` (`cucm_bridge_devices`) every 60 seconds and used during
 * SIPREC session setup to classify `isfocus` calls as CUCM Ad-Hoc conferences (`'adhoc'`)
 * versus scheduled/CMS conferences (`'conference'`).
 */

import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'

const log = createLogger('CUCM-BRIDGE-CACHE')
const SETTINGS_KEY = 'cucm_bridge_devices'
const REFRESH_INTERVAL_MS = 60_000

/** @type {Map<string, { name: string, className: string, modelName: string }>} */
let bridgeMap = new Map()
let lastLoadedAt = 0
/** @type {Promise<void>|null} */
let refreshInFlight = null

/**
 * Replaces the in-memory CUCM bridge/trunk device map from an array of device descriptors.
 *
 * @param {Array<{ name?: string, className?: string, modelName?: string }>} devicesList
 * @returns {void}
 */
export function setCucmBridgeCache(devicesList) {
  /** @type {Map<string, { name: string, className: string, modelName: string }>} */
  const next = new Map()
  if (Array.isArray(devicesList)) {
    for (const item of devicesList) {
      const name = String(item?.name || '').trim()
      if (!name) continue
      next.set(name.toUpperCase(), {
        name,
        className: String(item?.className || '').trim(),
        modelName: String(item?.modelName || '').trim(),
      })
    }
  }
  bridgeMap = next
  lastLoadedAt = Date.now()
}

/**
 * Refreshes the cached CUCM bridge/trunk device list from PostgreSQL (`platform_settings`),
 * coalescing concurrent refresh calls and throttling automatic checks to once per minute.
 *
 * @param {boolean} [force=false] - Bypass the 60s TTL and force an immediate DB read.
 * @returns {Promise<void>}
 */
export async function refreshCucmBridgeCache(force = false) {
  if (!force && Date.now() - lastLoadedAt < REFRESH_INTERVAL_MS) return
  if (refreshInFlight) return refreshInFlight

  refreshInFlight = (async () => {
    try {
      const res = await query(`SELECT value FROM platform_settings WHERE key = $1`, [SETTINGS_KEY])
      const raw = res.rows.at(0)?.value
      if (Array.isArray(raw)) {
        setCucmBridgeCache(raw)
      } else {
        lastLoadedAt = Date.now()
      }
    } catch (err) {
      log.warn('Failed to refresh CUCM bridge cache:', err.message)
      lastLoadedAt = Date.now()
    } finally {
      refreshInFlight = null
    }
  })()

  return refreshInFlight
}

/**
 * Classifies an `isfocus` conference call leg using the cached CUCM device inventory
 * (falling back to CUCM conference bridge naming/DN heuristics when uncached).
 *
 * @param {string} farDevice - Remote CUCM device name (`x-farenddevice`).
 * @param {string} [farAddr=''] - Remote address/DN (`x-farendaddr`).
 * @returns {{
 *   callType: 'adhoc'|'conference',
 *   sourceSystem: 'cucm'|'cms',
 *   matchedDevice: { name: string, className: string, modelName: string }|null
 * }}
 */
export function classifyConferenceByCucmDevice(farDevice, farAddr = '') {
  if (Date.now() - lastLoadedAt >= REFRESH_INTERVAL_MS) {
    refreshCucmBridgeCache(false).catch(() => {})
  }

  const key = String(farDevice || '')
    .trim()
    .toUpperCase()
  const entry = key ? bridgeMap.get(key) : null

  if (entry) {
    if (entry.className === 'Conference Bridge') {
      return { callType: 'adhoc', sourceSystem: 'cucm', matchedDevice: entry }
    }
    return {
      callType: 'conference',
      sourceSystem: entry.modelName === 'Cisco Meeting Server' ? 'cms' : 'cucm',
      matchedDevice: entry,
    }
  }

  // Fallback heuristics: CUCM conference bridge DNs (b00*) or device names (*-CB, CFB-*)
  const addrLower = String(farAddr || '')
    .trim()
    .toLowerCase()
  if (addrLower.startsWith('b00') || key.endsWith('-CB') || key.endsWith('_CB') || key.startsWith('CFB')) {
    return { callType: 'adhoc', sourceSystem: 'cucm', matchedDevice: null }
  }

  return { callType: 'conference', sourceSystem: 'cucm', matchedDevice: null }
}
