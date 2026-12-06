// backend/scripts/test-cms-api.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Diagnostic CLI script for verifying Cisco Meeting Server (CMS) REST API connectivity.
 * Fetches coSpaces, active calls, call details, and participants, prints summary tables to stdout,
 * and writes a full JSON snapshot to `/tmp/cms-api-dump.json`.
 */

import fs from 'node:fs/promises'
import { fetchActiveCalls, fetchCallDetails, fetchCallParticipants, fetchCoSpaces } from '../integrations/cms-api.js'

const DUMP_PATH = '/tmp/cms-api-dump.json'

/** Queries CMS REST endpoints (`coSpaces`, `calls`, `participants`) and writes `/tmp/cms-api-dump.json`. */
async function main() {
  console.log('1. Fetching coSpaces from CMS API...')
  const coSpaces = await fetchCoSpaces({ limit: 50 })
  console.log(`   Total coSpaces: ${coSpaces.total} (loaded: ${coSpaces.items.length})`)
  if (coSpaces.items.length > 0) {
    console.table(coSpaces.items.slice(0, 10))
  }

  console.log('\n2. Fetching active calls (/api/v1/calls)...')
  const activeCalls = await fetchActiveCalls({ limit: 50 })
  console.log(`   Active calls now: ${activeCalls.total}`)
  if (activeCalls.items.length > 0) {
    console.table(activeCalls.items)
  }

  /** @type {Array<{ details: any, participants: any[] }>} */
  const detailedCalls = []
  for (const call of activeCalls.items) {
    console.log(`\n3. Fetching details and participants for call ${call.id} (${call.name || 'unnamed'})...`)
    const details = await fetchCallDetails(call.id)
    const participants = await fetchCallParticipants(call.id)
    console.log(`   Participants: ${participants.total}`)
    if (participants.items.length > 0) {
      console.table(participants.items)
    }
    detailedCalls.push({
      details,
      participants: participants.items,
    })
  }

  const payload = {
    fetchedAt: new Date().toISOString(),
    coSpaces,
    activeCalls,
    detailedCalls,
  }

  await fs.writeFile(DUMP_PATH, JSON.stringify(payload, null, 2), 'utf8')
  console.log(`\nFull CMS API dump saved to ${DUMP_PATH}`)
}

main().catch((err) => {
  console.error('\n[TEST-CMS-API] Error executing:', err)
  process.exit(1)
})
