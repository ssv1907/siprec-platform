// tools/test-cucm-multiline.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Diagnostic CLI utility (`tools/test-cucm-multiline.js`) for verifying multi-line
 * Cisco UCM AXL `getPhone` / `updatePhone` operations.
 * Reads all line appearances on a target IP phone, optionally modifies the recording settings
 * on a single line (`--index`) while preserving all sibling lines intact (`--apply`), and
 * performs a post-update `getPhone` verification read.
 */

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const requireFromBackend = createRequire(path.resolve(__dirname, '../backend/package.json'))
const { XMLBuilder } = requireFromBackend('fast-xml-parser')

/**
 * Loads environment variables from the repository root `.env` file without overriding existing vars.
 *
 * @returns {void}
 */
function loadRootEnv() {
  const envPath = path.resolve(__dirname, '../.env')
  if (!fs.existsSync(envPath)) return
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx === -1) continue
    const key = line.slice(0, eqIdx).trim()
    const val = line
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (key && process.env[key] === undefined) process.env[key] = val
  }
}

loadRootEnv()

const { sendAxlRequest } = await import('../backend/integrations/cucm-soap-transport.js')
const { escapeXml, toArray } = await import('../backend/modules/siprec/xmlHelper.js')

/** @type {Map<number, string>} */
const REC_FLAG_TO_AXL = new Map([
  [0, 'Call Recording Disabled'],
  [1, 'Automatic Call Recording Enabled'],
  [2, 'Selective Call Recording Enabled'],
])

/**
 * Parses CLI flags passed to `test-cucm-multiline.js`.
 *
 * @param {string[]} argv
 * @returns {{ device: string, index: number, flag: number, profileUuid: string, mediaSource: number, apply: boolean }}
 */
function parseCliArgs(argv) {
  const args = { device: '', index: 1, flag: 1, profileUuid: '', mediaSource: 2, apply: false }
  const iter = argv.values()
  for (const token of iter) {
    if (token === '--device') args.device = String(iter.next().value || '').trim()
    else if (token === '--index') args.index = Number(iter.next().value || 1)
    else if (token === '--flag') args.flag = Number(iter.next().value ?? 1)
    else if (token === '--profile-uuid')
      args.profileUuid = String(iter.next().value || '')
        .trim()
        .replace(/^\{|\}$/g, '')
    else if (token === '--media') args.mediaSource = Number(iter.next().value || 2)
    else if (token === '--apply') args.apply = true
  }
  return args
}

/**
 * Projects raw AXL `line` objects into a compact summary table for `console.table`.
 *
 * @param {any[]} linesArray
 * @returns {Array<{ index: any, pattern: string, partition: string, recordingFlag: string, recordingMediaSource: string, recordingProfileName: string }>}
 */
function summarizeLines(linesArray) {
  return linesArray.map((line) => ({
    index: line.index,
    pattern: line.dirn?.pattern || '',
    partition: typeof line.dirn?.routePartitionName === 'object' ? line.dirn.routePartitionName['#text'] || '' : line.dirn?.routePartitionName || '(None)',
    recordingFlag: line.recordingFlag || '',
    recordingMediaSource: line.recordingMediaSource || '',
    recordingProfileName: typeof line.recordingProfileName === 'object' ? line.recordingProfileName['#text'] || line.recordingProfileName['@_uuid'] || '' : line.recordingProfileName || '(None)',
  }))
}

/**
 * Clones a raw AXL `line` entry and strips read-only UUID attributes before `updatePhone`.
 *
 * @param {any} rawLine
 * @returns {any}
 */
function sanitizeLineForUpdate(rawLine) {
  const clone = structuredClone(rawLine)
  delete clone['@_uuid']
  delete clone.uuid
  if (clone.dirn && typeof clone.dirn === 'object') {
    delete clone.dirn['@_uuid']
    delete clone.dirn.uuid
  }
  return clone
}

/**
 * Fetches all line appearances configured on `deviceName` via CUCM AXL `getPhone`.
 *
 * @param {string} deviceName
 * @returns {Promise<any[]>}
 */
async function fetchPhoneLines(deviceName) {
  const ret = await sendAxlRequest('getPhone', `<name>${escapeXml(deviceName)}</name>`)
  const phone = ret?.phone
  if (!phone) {
    throw new Error(`Device "${deviceName}" was not found in CUCM via getPhone.`)
  }
  return toArray(phone.lines?.line)
}

/**
 * CLI entrypoint executing read-only inspection or live multi-line `updatePhone` verification.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  if (!args.device) {
    console.error('Specify device name: node tools/test-cucm-multiline.js --device SEPXXXXXXXXXXXX [--index 1 --flag 1 --profile-uuid <UUID> --apply]')
    process.exit(1)
  }

  console.log(`\n[1] Reading all lines on device ${args.device} via getPhone...`)
  const rawLinesBefore = await fetchPhoneLines(args.device)
  console.log(`Lines found on device: ${rawLinesBefore.length}`)
  console.table(summarizeLines(rawLinesBefore))

  if (!args.apply) {
    console.log('Read-only mode (--apply not specified). No changes were sent to CUCM.')
    return
  }

  const axlFlag = REC_FLAG_TO_AXL.get(args.flag) || 'Call Recording Disabled'
  const axlMedia = args.mediaSource === 1 ? 'Gateway Preferred' : 'Phone Preferred'

  const updatedLines = rawLinesBefore.map((rawLine) => {
    const lineObj = sanitizeLineForUpdate(rawLine)
    if (Number(lineObj.index) === Number(args.index)) {
      lineObj.recordingFlag = axlFlag
      lineObj.recordingMediaSource = axlMedia
      if (args.profileUuid) {
        lineObj.recordingProfileName = { '@_uuid': `{${args.profileUuid}}` }
      }
    }
    return lineObj
  })

  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    format: true,
    suppressEmptyNode: false,
  })

  const linesXml = builder.build({ lines: { line: updatedLines } })
  const updateInnerXml = `
    <name>${escapeXml(args.device)}</name>
    ${linesXml}
  `

  console.log(`\n[2] Sending updatePhone for ${args.device} (preserving all ${updatedLines.length} lines, updating only index=${args.index} -> "${axlFlag}")...`)
  await sendAxlRequest('updatePhone', updateInnerXml)
  console.log('AXL updatePhone completed successfully!')

  console.log(`\n[3] Verification getPhone read after updatePhone...`)
  const rawLinesAfter = await fetchPhoneLines(args.device)
  console.log(`Lines on device after update: ${rawLinesAfter.length}`)
  console.table(summarizeLines(rawLinesAfter))
}

main().catch((err) => {
  console.error('\n[CUCM AXL TEST ERROR]:', err.message || err)
  process.exit(1)
})
