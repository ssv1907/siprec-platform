// backend/core/audit.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

import { query } from './db.js'

/**
 * Inserts an audit event into `audit_logs`.
 * Uses the default connection pool unless an active transaction client (`dbClient`) is passed.
 *
 * @param {Object} event
 * @param {string|number|null} [event.userId=null] - Actor's user ID.
 * @param {string|null} [event.username=null] - Actor's username (falls back to `userEmail`, then `'anonymous'`, max 128 chars).
 * @param {string|null} [event.userEmail=null] - Fallback actor identifier.
 * @param {string} event.action - Required action key (e.g., `'user.login'`, `'record.delete'`).
 * @param {string|null} [event.targetType=null] - Affected entity type (e.g., `'user'`, `'call'`).
 * @param {string|number|null} [event.targetId=null] - Affected entity ID (cast to string).
 * @param {string|null} [event.ipAddress=null] - Client IP address.
 * @param {string|null} [event.userAgent=null] - HTTP User-Agent (merged into `details.userAgent`).
 * @param {Object} [event.details={}] - Arbitrary metadata stored in the `details` JSONB column.
 * @param {{ query: Function }|null} [dbClient=null] - Optional transactional client with a `.query(sql, params)` method.
 * @returns {Promise<{ id: string|number, created_at: Date }>}
 */
export async function logAudit(
  {
    userId = null,
    username = null,
    userEmail = null,
    action,
    targetType = null,
    targetId = null,
    ipAddress = null,
    userAgent = null,
    details = {},
  },
  dbClient = null
) {
  const sql = `
    INSERT INTO audit_logs (
      user_id,
      username,
      action,
      target_type,
      target_id,
      ip_address,
      details
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
    RETURNING id, created_at
  `

  // Fallback chain: username -> email -> 'anonymous', truncated to fit VARCHAR(128)
  const actorUsername = String(username || userEmail || 'anonymous').slice(0, 128)

  // Avoid turning null/undefined into the literal string "null"
  const normalizedTargetId = targetId !== null && targetId !== undefined ? String(targetId) : null

  const mergedDetails = {
    ...(details && typeof details === 'object' ? details : {}),
    ...(userAgent ? { userAgent: String(userAgent) } : {}),
  }

  const params = [userId, actorUsername, action, targetType, normalizedTargetId, ipAddress, JSON.stringify(mergedDetails)]

  const executor = dbClient || { query }

  const res = await executor.query(sql, params)
  return res.rows.at(0)
}
