// backend/integrations/cucm-axl.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Cisco Unified Communications Manager (CUCM) AXL SOAP API operations.
 * Handles Informix SQL read queries (`executeSQLQuery`) and serialized phone line
 * recording configuration updates (`updatePhone`).
 */

import { buildModelsAuditSql, buildRecordingProfilesSql, buildUsersEndpointsSql } from '../modules/employees/cucmReadQueries.js'
import { escapeXml, toArray } from '../modules/siprec/xmlHelper.js'
import { enqueueAxlWrite, sendAxlRequest } from './cucm-soap-transport.js'

/** @type {Record<number, string>} */
const REC_FLAG_TO_AXL = Object.freeze({
  0: 'Call Recording Disabled',
  1: 'Automatic Call Recording Enabled',
  2: 'Selective Call Recording Enabled',
})

/** @type {Record<number, string>} */
const REC_MEDIA_SOURCE_TO_AXL = Object.freeze({
  1: 'Gateway Preferred',
  2: 'Phone Preferred',
})

/** Escapes single quotes for raw Informix SQL string literals (CUCM AXL `executeSQLQuery` lacks bind params). */
function escapeSqlLiteral(val) {
  return String(val || '').replace(/'/g, "''")
}

/**
 * Executes a read-only Informix SQL query via the CUCM AXL `executeSQLQuery` method.
 *
 * @param {string} sql - Informix SQL query string.
 * @returns {Promise<Record<string, any>[]>} Normalized array of result rows.
 */
export async function executeSqlQuery(sql) {
  const ret = await sendAxlRequest('executeSQLQuery', `<sql>${escapeXml(sql)}</sql>`)
  return toArray(ret?.row)
}

/**
 * Fetches CUCM end users, their assigned phone devices, directory numbers (DNs), and recording settings.
 *
 * @returns {Promise<Array<{
 *   cucmUserId: string,
 *   fullName: string,
 *   department: string|null,
 *   email: string|null,
 *   devicePkid: string|null,
 *   deviceName: string,
 *   deviceDescription: string,
 *   deviceModel: string,
 *   lineMapPkid: string|null,
 *   lineIndex: number,
 *   dn: string,
 *   recFlag: number,
 *   recProfileUuid: string|null,
 *   recProfileName: string|null,
 *   recMediaSource: number
 * }>>}
 */
export async function fetchUsersAndEndpoints() {
  const rows = await executeSqlQuery(buildUsersEndpointsSql())

  return rows.map((r) => ({
    cucmUserId: r.cucm_userid || '',
    fullName: (r.full_name || r.cucm_userid || '').trim(),
    department: r.department || null,
    email: r.email || null,
    devicePkid: r.device_pkid || null,
    deviceName: r.device_name || '',
    deviceDescription: r.device_description || '',
    deviceModel: r.device_model || '',
    lineMapPkid: r.line_map_pkid || null,
    lineIndex: Number(r.line_index || 1),
    dn: r.dn || '',
    recFlag: r.rec_flag !== undefined && r.rec_flag !== '' ? Number(r.rec_flag) : 0,
    recProfileUuid: r.rec_profile_uuid || null,
    recProfileName: r.rec_profile_name || null,
    recMediaSource: r.rec_media_source !== undefined && r.rec_media_source !== '' ? Number(r.rec_media_source) : 0,
  }))
}

/**
 * Fetches an aggregated count of devices and lines grouped by device model and filter status.
 *
 * @returns {Promise<Array<{ modelName: string, status: string, devicesCount: number, linesCount: number }>>}
 */
export async function fetchModelsAudit() {
  const rows = await executeSqlQuery(buildModelsAuditSql())
  return rows.map((r) => ({
    modelName: r.model_name || 'Unknown',
    status: r.filter_status || 'included',
    devicesCount: Number(r.devices_cnt || 0),
    linesCount: Number(r.lines_cnt || 0),
  }))
}

/**
 * Fetches all Conference Bridge (`tkclass = 4`) and SIP Trunk (`tkclass = 18`) devices configured in CUCM.
 *
 * @returns {Promise<Array<{ name: string, className: 'Conference Bridge'|'Trunk', modelName: string }>>}
 */
export async function fetchBridgeAndTrunkDevices() {
  // CUCM typeclass enum: 4 = Conference Bridge, 5 = Media Termination Point, 18 = Trunk
  const sql = `
    SELECT d.name, d.tkclass, tm.name AS model_name
    FROM device d
    JOIN typemodel tm ON tm.enum = d.tkmodel
    WHERE d.tkclass IN (4, 18)
    ORDER BY d.tkclass, d.name
  `
  const rows = await executeSqlQuery(sql)
  return rows
    .filter((r) => r.name)
    .map((r) => ({
      name: String(r.name).trim(),
      className: Number(r.tkclass) === 4 ? 'Conference Bridge' : 'Trunk',
      modelName: String(r.model_name || '').trim(),
    }))
}

/**
 * Fetches available CUCM Recording Profiles (`recordingprofile` table).
 *
 * @returns {Promise<Record<string, any>[]>}
 */
export async function fetchRecordingProfiles() {
  return executeSqlQuery(buildRecordingProfilesSql())
}

/** Looks up the Route Partition name required to uniquely identify a DN in AXL `updatePhone`. */
async function resolveLinePartitionName(deviceName, dn, lineIndex) {
  const safeDev = escapeSqlLiteral(deviceName)
  const safeDn = escapeSqlLiteral(dn)
  const idx = Number(lineIndex) || 1

  const sql = `
    SELECT FIRST 1 COALESCE(rp.name, '') AS partition_name
    FROM device d
    JOIN devicenumplanmap dnpm ON dnpm.fkdevice = d.pkid
    JOIN numplan np ON np.pkid = dnpm.fknumplan
    LEFT JOIN routepartition rp ON rp.pkid = np.fkroutepartition
    WHERE d.name = '${safeDev}'
      AND np.dnorpattern = '${safeDn}'
      AND dnpm.numplanindex = ${idx}
  `
  const rows = await executeSqlQuery(sql)
  if (rows.length === 0) {
    throw new Error(`Line ${dn} (index=${idx}) not found on device ${deviceName} in CUCM.`)
  }
  return String(rows.at(0)?.partition_name || '').trim()
}

/**
 * Updates call recording settings on a specific device line via AXL `updatePhone`.
 * Enqueued through `enqueueAxlWrite` to respect CUCM AXL write rate limits.
 *
 * @param {Object} params
 * @param {string} params.deviceName - CUCM device name (e.g., `'SEP001122334455'`, `'CSFJDOE'`).
 * @param {string} params.dn - Directory number / extension pattern.
 * @param {number} [params.lineIndex=1] - 1-based line appearance index on the device.
 * @param {number} [params.recFlag=1] - Recording mode (`0` = Disabled, `1` = Automatic, `2` = Selective).
 * @param {string|null} [params.recProfileUuid=null] - Recording profile UUID (braces optional; clears profile if omitted).
 * @param {number} [params.recMediaSource=2] - Media fork source (`1` = Gateway Preferred, `2` = Phone Preferred).
 * @returns {Promise<any>}
 */
export async function updateLineRecording({ deviceName, dn, lineIndex = 1, recFlag = 1, recProfileUuid = null, recMediaSource = 2 }) {
  const axlFlag = REC_FLAG_TO_AXL[Number(recFlag)] || 'Call Recording Disabled'
  const axlMedia = REC_MEDIA_SOURCE_TO_AXL[Number(recMediaSource)] || null
  // Normalize UUID by stripping curly braces before wrapping in AXL `{uuid}` format
  const cleanUuid = recProfileUuid
    ? String(recProfileUuid)
        .trim()
        .replace(/^\{|\}$/g, '')
    : ''

  const partitionName = await resolveLinePartitionName(deviceName, dn, lineIndex)
  const partitionXml = partitionName ? `<routePartitionName>${escapeXml(partitionName)}</routePartitionName>` : `<routePartitionName/>`

  const profileXml = cleanUuid ? `<recordingProfileName uuid="{${escapeXml(cleanUuid)}}"/>` : `<recordingProfileName/>`
  const mediaXml = axlMedia ? `<recordingMediaSource>${escapeXml(axlMedia)}</recordingMediaSource>` : ''

  const innerXml = `
    <name>${escapeXml(deviceName)}</name>
    <lines>
      <line>
        <index>${Number(lineIndex) || 1}</index>
        <dirn>
          <pattern>${escapeXml(dn)}</pattern>
          ${partitionXml}
        </dirn>
        <recordingFlag>${escapeXml(axlFlag)}</recordingFlag>
        ${mediaXml}
        ${profileXml}
      </line>
    </lines>
  `
  return enqueueAxlWrite(() => sendAxlRequest('updatePhone', innerXml))
}
