// backend/scripts/sync-cucm.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview CUCM 15 AXL directory and device synchronization job.
 * Fetches active end users, phones/softphones, and Conference Bridge / SIP Trunk devices from CUCM,
 * reconciles `employees` and `employee_endpoints` inside a PostgreSQL transaction,
 * updates `cucm_bridge_devices` in `platform_settings`, and supports standalone CLI execution.
 */

import '../core/tls.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closePool, withTransaction } from '../core/db.js'
import { createLogger } from '../core/logger.js'
import { fetchBridgeAndTrunkDevices, fetchUsersAndEndpoints } from '../integrations/cucm-axl.js'
import { setCucmBridgeCache } from '../modules/siprec/cucmBridgeCache.js'
import { deactivateMissingEmployeesAndPurgeEndpointsInTx, deleteRemovedEmployeeEndpointsInTx, upsertSyncedEmployeeInTx, upsertSyncedEndpointInTx } from '../modules/employees/cucmSyncQueries.js'

const log = createLogger('CUCM-SYNC')

/**
 * Synchronizes active CUCM users, their SIP endpoints, and bridge/trunk device definitions
 * into PostgreSQL and refreshes the in-memory CUCM bridge lookup cache.
 *
 * @returns {Promise<{
 *   employeesUpserted: number,
 *   endpointsUpserted: number,
 *   endpointsDeleted: number,
 *   employeesDeactivated: number
 * }>}
 */
export async function syncCucmDirectory() {
  const startedAt = Date.now()
  log.info('Starting synchronization of employees and devices from Cisco UCM 15...')

  const rawEndpoints = await fetchUsersAndEndpoints()
  log.info(`Retrieved ${rawEndpoints.length} endpoint records from CUCM.`)

  // Safety guard: abort before deactivating users if CUCM returns an empty dataset
  if (rawEndpoints.length === 0) {
    log.warn('CUCM returned 0 records. Mass deactivation skipped to avoid accidental clearing of the directory.')
    return { employeesUpserted: 0, endpointsUpserted: 0, endpointsDeleted: 0, employeesDeactivated: 0 }
  }

  /** @type {Map<string, { cucmUserId: string, fullName: string, department: string|null, email: string|null, endpoints: any[] }>} */
  const usersMap = new Map()
  for (const row of rawEndpoints) {
    if (!row.cucmUserId) continue

    let user = usersMap.get(row.cucmUserId)
    if (!user) {
      user = {
        cucmUserId: row.cucmUserId,
        fullName: row.fullName || row.cucmUserId,
        department: row.department || null,
        email: row.email || null,
        endpoints: [],
      }
      usersMap.set(row.cucmUserId, user)
    }

    if (row.deviceName && row.dn) {
      user.endpoints.push(row)
    }
  }

  const stats = await withTransaction(async (client) => {
    let employeesUpserted = 0
    let endpointsUpserted = 0
    let endpointsDeleted = 0
    /** @type {string[]} */
    const activeCucmUserIds = []

    for (const user of usersMap.values()) {
      activeCucmUserIds.push(user.cucmUserId)

      const employeeId = await upsertSyncedEmployeeInTx(client, user)
      employeesUpserted += 1

      /** @type {Set<string>} */
      const activeKeysSet = new Set()

      for (const ep of user.endpoints) {
        const key = `${ep.deviceName}::${ep.dn}`
        if (activeKeysSet.has(key)) continue
        activeKeysSet.add(key)

        await upsertSyncedEndpointInTx(client, { employeeId, ep })
        endpointsUpserted += 1
      }

      endpointsDeleted += await deleteRemovedEmployeeEndpointsInTx(client, employeeId, [...activeKeysSet])
    }

    const deactStats = await deactivateMissingEmployeesAndPurgeEndpointsInTx(client, activeCucmUserIds)
    endpointsDeleted += deactStats.endpointsDeleted

    return {
      employeesUpserted,
      endpointsUpserted,
      endpointsDeleted,
      employeesDeactivated: deactStats.employeesDeactivated,
    }
  })

  try {
    const bridgeDevices = await fetchBridgeAndTrunkDevices()
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ('cucm_bridge_devices', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(bridgeDevices)],
      )
    })
    setCucmBridgeCache(bridgeDevices)
    log.info(`Synchronized CUCM bridge/trunk device directory: ${bridgeDevices.length} devices.`)
  } catch (bridgeErr) {
    log.warn('Failed to update CUCM bridge/trunk device directory:', bridgeErr.message)
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
  log.info(`Synchronization completed in ${elapsedSec} seconds: ${stats.employeesUpserted} employees updated, ${stats.endpointsUpserted} endpoints added, ${stats.endpointsDeleted} endpoints deleted, ${stats.employeesDeactivated} inactive users deactivated.`)

  return stats
}

const entryScript = process.argv.at(1)
const isDirectCliRun = Boolean(entryScript && path.resolve(entryScript) === fileURLToPath(import.meta.url))

if (isDirectCliRun) {
  syncCucmDirectory()
    .catch((err) => {
      log.error('Critical error during CUCM synchronization:', err)
      process.exitCode = 1
    })
    .finally(async () => {
      await closePool()
    })
}
