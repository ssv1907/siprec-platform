// backend/integrations/ldap-auth.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Active Directory (LDAP/LDAPS) authentication and directory lookup module.
 * Performs two-step bind authentication (service account search followed by user bind)
 * and filters out disabled AD accounts via `userAccountControl` bitmask `2`.
 */

import fs from 'node:fs'
import ldap from 'ldapjs'
import { config } from '../core/config.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('LDAP')
const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt'

function getTlsOptions() {
  if (fs.existsSync(SYSTEM_CA_BUNDLE)) {
    return {
      ca: fs.readFileSync(SYSTEM_CA_BUNDLE),
      rejectUnauthorized: true,
    }
  }

  return { rejectUnauthorized: true }
}

/** Escapes RFC 4515 special characters (`\`, `*`, `(`, `)`, NUL) to prevent LDAP filter injection. */
function escapeLdapFilter(value) {
  return String(value ?? '').replace(/[\\*()\0]/g, (ch) => {
    const hex = ch.charCodeAt(0).toString(16).padStart(2, '0')
    return `\\${hex}`
  })
}

function createLdapClient() {
  if (!config.ldap.url) {
    throw new Error('[LDAP] LDAP_URL is not set in /opt/siprec-platform/.env')
  }

  const client = ldap.createClient({
    url: config.ldap.url,
    tlsOptions: getTlsOptions(),
    connectTimeout: 8000,
    timeout: 8000,
  })

  // Prevent unhandled 'error' events on socket drops from crashing the Node process
  client.on('error', (err) => {
    log.debug(`LDAP client socket error event: ${err.message}`)
  })

  return client
}

function safeUnbind(client) {
  if (!client) return
  try {
    client.unbind(() => {})
  } catch {
    // Ignore errors when closing an already disconnected socket
  }
}

function bindAsync(client, dn, password) {
  return new Promise((resolve, reject) => {
    client.bind(dn, password, (err) => {
      if (err) return reject(err)
      resolve(undefined)
    })
  })
}

/** Checks for LDAP result code 49 (`InvalidCredentialsError`). */
function isInvalidCredentialsError(err) {
  if (!err) return false
  return err.name === 'InvalidCredentialsError' || err.code === 49
}

/**
 * Searches Active Directory under `baseDn` and normalizes `ldapjs` entry attributes into plain objects.
 *
 * @param {import('ldapjs').Client} client
 * @param {string} baseDn
 * @param {string} filter
 * @param {number} [sizeLimit=2]
 * @returns {Promise<Record<string, any>[]>}
 */
function searchMatchedUsers(client, baseDn, filter, sizeLimit = 2) {
  return new Promise((resolve, reject) => {
    const opts = {
      scope: 'sub',
      filter,
      sizeLimit,
      attributes: ['distinguishedName', 'sAMAccountName', 'userPrincipalName', 'displayName', 'cn', 'mail', 'department'],
    }

    client.search(baseDn, opts, (err, res) => {
      if (err) return reject(err)

      /** @type {Record<string, any>[]} */
      const entries = []

      res.on('searchEntry', (entry) => {
        /** @type {Record<string, any>} */
        const obj = {}
        for (const attr of entry.attributes || []) {
          obj[attr.type] = attr.values?.length > 1 ? attr.values : attr.values?.at(0) || ''
        }
        obj.dn = entry.objectName?.toString() || obj.distinguishedName || ''
        entries.push(obj)
      })

      res.on('error', (searchErr) => reject(searchErr))
      res.on('end', () => resolve(entries))
    })
  })
}

/**
 * Authenticates an Active Directory user against `mail`, `userPrincipalName`, or `sAMAccountName`.
 * Binds with the service account first to resolve the user's DN/UPN, then verifies the password via a second bind.
 *
 * @param {string} loginInput - Username, UPN (`user@domain`), or email address.
 * @param {string} password - User password.
 * @returns {Promise<{ username: string, email: string|null, fullName: string, department: string|null, upn: string|null }|null>}
 * Normalized user profile on success, or `null` if not found, disabled, ambiguous, or invalid password.
 */
export async function authenticateAdUser(loginInput, password) {
  if (typeof loginInput !== 'string' || typeof password !== 'string') {
    return null
  }

  const trimmedLogin = loginInput.trim()

  if (!trimmedLogin || !password) {
    return null
  }

  const safeLogin = escapeLdapFilter(trimmedLogin)
  // Exclude disabled accounts via LDAP_MATCHING_RULE_BIT_AND (1.2.840.113556.1.4.803) for ACCOUNTDISABLE (2)
  const filter = `(&(objectClass=user)(objectCategory=person)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(|(mail=${safeLogin})(userPrincipalName=${safeLogin})(sAMAccountName=${safeLogin})))`

  log.debug(`Searching for user in AD for "${trimmedLogin}"`)

  const serviceClient = createLdapClient()
  /** @type {Record<string, any>[]} */
  let entries = []

  try {
    await bindAsync(serviceClient, config.ldap.bindDn, config.ldap.bindPassword)
    entries = await searchMatchedUsers(serviceClient, config.ldap.baseDn, filter)
  } finally {
    safeUnbind(serviceClient)
  }

  const userEntry = entries.at(0)
  if (!userEntry || !userEntry.dn) {
    log.warn(`User "${trimmedLogin}" not found in Active Directory or account is disabled.`)
    return null
  }

  if (entries.length > 1) {
    log.warn(`Ambiguous search result in AD for "${trimmedLogin}" (found ${entries.length} entries).`)
    return null
  }

  const bindTarget = userEntry.userPrincipalName || userEntry.dn
  const userClient = createLdapClient()

  try {
    await bindAsync(userClient, bindTarget, password)
    log.info(`Successful AD authentication: ${userEntry.sAMAccountName || trimmedLogin}`)
  } catch (err) {
    if (isInvalidCredentialsError(err)) {
      log.warn(`Incorrect AD password for "${bindTarget}": ${err.message}`)
      return null
    }

    throw err
  } finally {
    safeUnbind(userClient)
  }

  return {
    username: userEntry.sAMAccountName || trimmedLogin,
    email: userEntry.mail || userEntry.userPrincipalName || null,
    fullName: userEntry.displayName || userEntry.cn || userEntry.sAMAccountName || trimmedLogin,
    department: userEntry.department || null,
    upn: userEntry.userPrincipalName || null,
  }
}

function mapAdEntry(entry) {
  return {
    username: entry.sAMAccountName || entry.userPrincipalName || '',
    email: entry.mail || entry.userPrincipalName || null,
    fullName: entry.displayName || entry.cn || entry.sAMAccountName || '',
    department: entry.department || null,
    upn: entry.userPrincipalName || null,
  }
}

/**
 * Searches active AD users by substring match across `sAMAccountName`, `displayName`, `cn`, and `mail`.
 *
 * @param {string} queryStr - Search query (minimum 2 characters).
 * @param {number} [limit=15] - Maximum number of entries to return.
 * @returns {Promise<Array<{ username: string, email: string|null, fullName: string, department: string|null, upn: string|null }>>}
 */
export async function searchAdUsers(queryStr, limit = 15) {
  const trimmed = String(queryStr || '').trim()
  if (trimmed.length < 2) return []

  const safe = escapeLdapFilter(trimmed)
  const filter = `(&(objectClass=user)(objectCategory=person)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(|(sAMAccountName=*${safe}*)(displayName=*${safe}*)(cn=*${safe}*)(mail=*${safe}*)))`

  const serviceClient = createLdapClient()
  try {
    await bindAsync(serviceClient, config.ldap.bindDn, config.ldap.bindPassword)
    const entries = await searchMatchedUsers(serviceClient, config.ldap.baseDn, filter, limit)
    return entries.filter((e) => e.sAMAccountName || e.mail).map(mapAdEntry)
  } finally {
    safeUnbind(serviceClient)
  }
}

/**
 * Performs an exact lookup of a single active AD user by login, UPN, or email without password verification.
 *
 * @param {string} loginInput - Exact `sAMAccountName`, `userPrincipalName`, or `mail`.
 * @returns {Promise<{ username: string, email: string|null, fullName: string, department: string|null, upn: string|null }|null>}
 */
export async function lookupAdUser(loginInput) {
  const trimmed = String(loginInput || '').trim()
  if (!trimmed) return null

  const safe = escapeLdapFilter(trimmed)
  const filter = `(&(objectClass=user)(objectCategory=person)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(|(mail=${safe})(userPrincipalName=${safe})(sAMAccountName=${safe})))`

  const serviceClient = createLdapClient()
  try {
    await bindAsync(serviceClient, config.ldap.bindDn, config.ldap.bindPassword)
    const entries = await searchMatchedUsers(serviceClient, config.ldap.baseDn, filter, 2)
    const matched = entries.at(0)
    if (entries.length !== 1 || !matched?.dn) return null
    return mapAdEntry(matched)
  } finally {
    safeUnbind(serviceClient)
  }
}
