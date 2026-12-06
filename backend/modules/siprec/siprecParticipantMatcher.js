// backend/modules/siprec/siprecParticipantMatcher.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview SIP/TEL URI identifier extractors and transactional employee lookup helpers.
 * Matches SIPREC participants against `employee_endpoints` and `employees` using a fallback chain:
 * exact `(deviceName, dn)` -> normalized directory number (`7`/`8` 11-digit stripping) -> email address.
 */

/**
 * Extracts the directory number or user part from a `sip:`, `sips:`, or `tel:` URI.
 *
 * @param {string} uri - Raw SIP/TEL URI or `user@host` string.
 * @returns {string}
 */
export function extractDnFromUri(uri) {
  if (!uri) return ''
  const match = String(uri)
    .trim()
    .match(/^(?:sips?|tel):([^@;>\s]+)/i)
  if (match) return match.at(1) ?? ''
  const atIdx = String(uri).indexOf('@')
  return atIdx > 0 ? String(uri).slice(0, atIdx) : ''
}

/**
 * Extracts a normalized `user@domain` email address from a SIP URI or plain email string.
 *
 * @param {string} uri - Raw SIP URI or email address.
 * @returns {string}
 */
export function extractEmailFromUri(uri) {
  if (!uri) return ''
  const s = String(uri).trim().replace(/^</, '').replace(/>$/, '')
  const m = s.match(/^(?:sips?|tel):([^;>\s@]+)@([^;>\s]+)/i)
  if (m) return `${m.at(1)}@${m.at(2)}`

  if (/^[^@\s]+@[^@\s]+$/.test(s)) return s
  return ''
}

/** Strips non-digits and removes a leading `7` or `8` trunk/country prefix from 11-digit Russian phone numbers. */
function normalizeDn(dn) {
  const digits = String(dn || '').replace(/\D/g, '')
  if (!digits) return String(dn || '')

  if (digits.length === 11 && (digits.startsWith('7') || digits.startsWith('8'))) return digits.slice(1)

  return digits
}

/**
 * Resolves a SIPREC participant to an internal `employees` row inside an active database transaction.
 * Tries `(deviceName, dn)` first, then raw and trunk-normalized `dn`, and finally corporate email.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {Object} criteria
 * @param {string} [criteria.deviceName] - CUCM endpoint device name (e.g., `'SEP...'`, `'CSF...'`).
 * @param {string} [criteria.dn] - Directory number or external caller ID.
 * @param {string} [criteria.uri] - Full SIP AOR URI used as email fallback.
 * @returns {Promise<{ id: number, full_name: string, is_active: boolean }|null>}
 */
export async function matchEmployeeInTx(client, { deviceName, dn, uri }) {
  if (deviceName && dn) {
    const exact = await client.query(
      `
      SELECT e.id, e.full_name, e.is_active
      FROM employee_endpoints ep
      JOIN employees e ON e.id = ep.employee_id
      WHERE ep.device_name = $1 AND ep.dn = $2
      ORDER BY ep.is_active DESC, e.is_active DESC, ep.id ASC
      LIMIT 1
      `,
      [deviceName, dn],
    )
    if (exact.rows.length > 0) {
      return exact.rows.at(0)
    }
  }

  if (dn) {
    const candidates = Array.from(new Set([String(dn), normalizeDn(dn)])).filter(Boolean)
    for (const candidate of candidates) {
      const byDn = await client.query(
        `
        SELECT e.id, e.full_name, e.is_active
        FROM employee_endpoints ep
        JOIN employees e ON e.id = ep.employee_id
        WHERE ep.dn = $1
        ORDER BY ep.is_active DESC, e.is_active DESC, ep.id ASC
        LIMIT 1
        `,
        [candidate],
      )
      if (byDn.rows.length > 0) {
        return byDn.rows.at(0)
      }
    }
  }

  const email = extractEmailFromUri(uri)
  if (email.includes('@') && email.split('@').at(1)?.includes('.')) {
    const byEmail = await client.query(
      `
      SELECT id, full_name, is_active
      FROM employees
      WHERE LOWER(email) = LOWER($1)
      ORDER BY is_active DESC, id ASC
      LIMIT 1
      `,
      [email],
    )
    if (byEmail.rows.length > 0) {
      return byEmail.rows.at(0)
    }
  }

  return null
}
