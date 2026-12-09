// backend/modules/settings/cmeGatewaysService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Service layer for managing Cisco CME / IOS-XE voice gateway dialplan prefixes
 * (`cme_gateways` table) and recording configuration changes in `audit_logs`.
 */

import { query, withTransaction } from '../../core/db.js'

const IPV4_REGEX = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const PREFIX_REGEX = /^[+0-9#*]{1,24}$/

/**
 * Returns all configured Cisco CME gateways ordered by IP address.
 *
 * @returns {Promise<Array<{ id: number, gateway_ip: string, dialplan_prefix: string, extension_len: number, description: string, is_active: boolean, created_at: string, updated_at: string }>>}
 */
export async function listCmeGateways() {
  const res = await query(`
    SELECT id, gateway_ip, dialplan_prefix, extension_len, description, is_active, created_at, updated_at
    FROM cme_gateways
    ORDER BY gateway_ip ASC
  `)
  return res.rows
}

/**
 * Validates and normalizes incoming gateway payload fields.
 *
 * @param {Record<string, any>} payload
 * @returns {{ gatewayIp: string, dialplanPrefix: string, extensionLen: number, description: string, isActive: boolean }}
 */
function normalizeGatewayInput(payload) {
  const gatewayIp = String(payload?.gateway_ip ?? payload?.gatewayIp ?? '').trim()
  const dialplanPrefix = String(payload?.dialplan_prefix ?? payload?.dialplanPrefix ?? '').trim()
  const extLenRaw = Number(payload?.extension_len ?? payload?.extensionLen ?? 3)
  const description = String(payload?.description ?? '')
    .trim()
    .slice(0, 255)
  const isActive = payload?.is_active !== undefined ? Boolean(payload.is_active) : payload?.isActive !== undefined ? Boolean(payload.isActive) : true

  if (!IPV4_REGEX.test(gatewayIp)) {
    const err = new Error('Invalid gateway IPv4 address')
    err.statusCode = 400
    throw err
  }
  if (!PREFIX_REGEX.test(dialplanPrefix)) {
    const err = new Error('Invalid dialplan prefix (digits, +, #, * only)')
    err.statusCode = 400
    throw err
  }
  if (!Number.isInteger(extLenRaw) || extLenRaw < 2 || extLenRaw > 6) {
    const err = new Error('Extension length must be between 2 and 6 digits')
    err.statusCode = 400
    throw err
  }

  return {
    gatewayIp,
    dialplanPrefix,
    extensionLen: extLenRaw,
    description,
    isActive,
  }
}

/**
 * Creates a new CME gateway dialplan prefix entry and records an audit event.
 *
 * @param {Record<string, any>} payload
 * @param {{ id?: number, username?: string }|null} [actor=null]
 * @returns {Promise<any>}
 */
export async function createCmeGateway(payload, actor = null) {
  const input = normalizeGatewayInput(payload)

  return withTransaction(async (client) => {
    const existing = await client.query(`SELECT id FROM cme_gateways WHERE gateway_ip = $1`, [input.gatewayIp])
    if ((existing.rowCount ?? 0) > 0) {
      const err = new Error(`Gateway ${input.gatewayIp} is already configured`)
      err.statusCode = 409
      throw err
    }

    const inserted = await client.query(
      `
      INSERT INTO cme_gateways (gateway_ip, dialplan_prefix, extension_len, description, is_active)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, gateway_ip, dialplan_prefix, extension_len, description, is_active, created_at, updated_at
      `,
      [input.gatewayIp, input.dialplanPrefix, input.extensionLen, input.description || null, input.isActive],
    )
    const row = inserted.rows.at(0)

    await client.query(
      `INSERT INTO audit_logs (user_id, username, action, target_type, target_id, details)
       VALUES ($1, $2, 'cme_gateway.created', 'cme_gateway', $3, $4::jsonb)`,
      [actor?.id || null, actor?.username || 'system', String(row.id), JSON.stringify(row)],
    )

    return row
  })
}

/**
 * Updates an existing CME gateway entry by ID and records an audit event.
 *
 * @param {number|string} id
 * @param {Record<string, any>} payload
 * @param {{ id?: number, username?: string }|null} [actor=null]
 * @returns {Promise<any>}
 */
export async function updateCmeGateway(id, payload, actor = null) {
  const input = normalizeGatewayInput(payload)

  return withTransaction(async (client) => {
    const conflict = await client.query(`SELECT id FROM cme_gateways WHERE gateway_ip = $1 AND id <> $2`, [input.gatewayIp, id])
    if ((conflict.rowCount ?? 0) > 0) {
      const err = new Error(`Gateway ${input.gatewayIp} is already configured`)
      err.statusCode = 409
      throw err
    }

    const updated = await client.query(
      `
      UPDATE cme_gateways
      SET gateway_ip = $1,
          dialplan_prefix = $2,
          extension_len = $3,
          description = $4,
          is_active = $5
      WHERE id = $6
      RETURNING id, gateway_ip, dialplan_prefix, extension_len, description, is_active, created_at, updated_at
      `,
      [input.gatewayIp, input.dialplanPrefix, input.extensionLen, input.description || null, input.isActive, id],
    )
    const row = updated.rows.at(0)
    if (!row) {
      const err = new Error('CME gateway not found')
      err.statusCode = 404
      throw err
    }

    await client.query(
      `INSERT INTO audit_logs (user_id, username, action, target_type, target_id, details)
       VALUES ($1, $2, 'cme_gateway.updated', 'cme_gateway', $3, $4::jsonb)`,
      [actor?.id || null, actor?.username || 'system', String(row.id), JSON.stringify(row)],
    )

    return row
  })
}

/**
 * Deletes a CME gateway entry by ID and records an audit event.
 *
 * @param {number|string} id
 * @param {{ id?: number, username?: string }|null} [actor=null]
 * @returns {Promise<void>}
 */
export async function deleteCmeGateway(id, actor = null) {
  await withTransaction(async (client) => {
    const deleted = await client.query(`DELETE FROM cme_gateways WHERE id = $1 RETURNING id, gateway_ip, dialplan_prefix`, [id])
    const row = deleted.rows.at(0)
    if (!row) {
      const err = new Error('CME gateway not found')
      err.statusCode = 404
      throw err
    }

    await client.query(
      `INSERT INTO audit_logs (user_id, username, action, target_type, target_id, details)
       VALUES ($1, $2, 'cme_gateway.deleted', 'cme_gateway', $3, $4::jsonb)`,
      [actor?.id || null, actor?.username || 'system', String(row.id), JSON.stringify(row)],
    )
  })
}
