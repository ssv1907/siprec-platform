// backend/scripts/test-cucm-axl.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Diagnostic CLI script for verifying Cisco UCM 15 AXL connectivity and SQL queries.
 * Inspects recording profiles, end-user endpoints, device model inclusion/exclusion counts,
 * and optional per-device `getPhone` SOAP responses, writing a raw JSON dump to `/tmp/cucm-axl-dump.json`.
 */

import fs from 'node:fs/promises'
import { fetchModelsAudit, fetchRecordingProfiles, fetchUsersAndEndpoints } from '../integrations/cucm-axl.js'
import { sendAxlRequest } from '../integrations/cucm-soap-transport.js'
import { escapeXml, toArray } from '../modules/siprec/xmlHelper.js'

const DUMP_PATH = '/tmp/cucm-axl-dump.json'
const TARGET_FILTER = (process.argv.at(2) || '').trim()

/** Replaces `undefined`, `null`, and empty strings with explicit sentinel tags for `console.table`. */
function inspectRawValue(val) {
  if (val === undefined) return '<UNDEFINED>'
  if (val === null) return '<NULL>'
  if (val === '') return '<EMPTY_STRING>'
  return val
}

/** Maps all properties of a record object through `inspectRawValue`. */
function inspectRow(rowObj) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const [k, v] of Object.entries(rowObj)) {
    out[k] = inspectRawValue(v)
  }
  return out
}

/** Queries raw device attributes and line appearances for `deviceName` via AXL `getPhone`. */
async function fetchRawPhoneLinesViaAxl(deviceName) {
  const ret = await sendAxlRequest('getPhone', `<name>${escapeXml(deviceName)}</name>`)
  const phone = ret?.phone
  const lines = toArray(phone?.lines?.line)

  return {
    rawPhoneMeta: inspectRow({
      name: phone?.name,
      model: phone?.model,
      builtInBridgeStatus: phone?.builtInBridgeStatus,
    }),
    rawLines: lines.map((l) =>
      inspectRow({
        index: l?.index,
        dn: l?.dirn?.pattern,
        recordingFlag: l?.recordingFlag,
        recordingProfileNameText: typeof l?.recordingProfileName === 'object' ? l?.recordingProfileName?.['#text'] : l?.recordingProfileName,
        recordingProfileUuidAttr: typeof l?.recordingProfileName === 'object' ? l?.recordingProfileName?.['@_uuid'] : undefined,
        recordingMediaSource: l?.recordingMediaSource,
      }),
    ),
  }
}
