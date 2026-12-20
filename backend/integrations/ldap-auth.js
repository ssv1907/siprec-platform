// backend/integrations/ldap-auth.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Active Directory (LDAP/LDAPS) authentication and directory lookup module (`ldapts`).
 * Performs two-step bind authentication (service account search followed by user bind)
 * using structured `ldapts` filter objects to prevent LDAP filter injection, and filters out
 * disabled AD accounts via `userAccountControl` bitmask `2`.
 */

import fs from 'node:fs'
import { AndFilter, Client, EqualityFilter, ExtensibleFilter, InvalidCredentialsError, NotFilter, OrFilter, SubstringFilter } from 'ldapts'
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

/**
 * Builds the base Active Directory filter matching enabled person accounts
 * (`(&(objectClass=user)(objectCategory=person)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))`).
 */
function createEnabledPersonConditions() {
  return [
    new EqualityFilter({ attribute: 'objectClass', value: 'user' }),
    new EqualityFilter({ attribute: 'objectCategory', value: 'person' }),
    new NotFilter({
      filter: new ExtensibleFilter({
        matchType: 'userAccountControl',
        rule: '1.2.840.113556.1.4.803',
        value: '2',
      }),
    }),
  ]
}

/** Builds a structured exact-match LDAP filter across `mail`, `userPrincipalName`, and `sAMAccountName`. */
function buildExactUserFilter(loginValue) {
  return new AndFilter({
    filters: [
      ...createEnabledPersonConditions(),
      new OrFilter({
        filters: [new EqualityFilter({ attribute: 'mail', value: loginValue }), new EqualityFilter({ attribute: 'userPrincipalName', value: loginValue }), new EqualityFilter({ attribute: 'sAMAccountName', value: loginValue })],
      }),
    ],
  })
}

/** Builds a structured substring LDAP filter across `sAMAccountName`, `displayName`, `cn`, and `mail`. */
function buildSubstringUserFilter(searchValue) {
  return new AndFilter({
    filters: [
      ...createEnabledPersonConditions(),
      new OrFilter({
        filters: [new SubstringFilter({ attribute: 'sAMAccountName', any: [searchValue] }), new SubstringFilter({ attribute: 'displayName', any: [searchValue] }), new SubstringFilter({ attribute: 'cn', any: [searchValue] }), new SubstringFilter({ attribute: 'mail', any: [searchValue] })],
      }),
    ],
  })
}

function createLdapClient() {
  if (!config.ldap.url) {
    throw new Error('[LDAP] LDAP_URL is not set in /opt/siprec-platform/.env')
  }

  return new Client({
    url: config.ldap.url,
    tlsOptions: getTlsOptions(),
    connectTimeout: 8000,
    timeout: 8000,
  })
}

async function safeUnbind(client) {
  if (!client) return
  try {
    await client.unbind()
  } catch {
    // Ignore errors when closing an already disconnected socket
  }
}

/** Checks for LDAP result code 49 (`InvalidCredentialsError`). */
function isInvalidCredentialsError(err) {
  if (!err) return false
  return err instanceof InvalidCredentialsError || err.name === 'InvalidCredentialsError' || err.code === 49
}

/**
 * Searches Active Directory under `baseDn` and normalizes `ldapts` entry attributes into plain objects.
 *
 * @param {Client} client
 * @param {string} baseDn
 * @param {import('ldapts').Filter} filter
 * @param {number} [sizeLimit=2]
 * @returns {Promise<Record<string, any>[]>}
 */
async function searchMatchedUsers(client, baseDn, filter, sizeLimit = 2) {
  const { searchEntries } = await client.search(baseDn, {
    scope: 'sub',
    filter,
    sizeLimit,
    attributes: ['distinguishedName', 'sAMAccountName', 'userPrincipalName', 'displayName', 'cn', 'mail', 'department'],
  })

  return (searchEntries || []).map((entry) => {
    /** @type {Record<string, any>} */
    const obj = {}
    for (const [key, val] of Object.entries(entry)) {
      if (key === 'dn') continue
      obj[key] = Array.isArray(val) ? val : String(val ?? '')
    }
    obj.dn = entry.dn || obj.distinguishedName || ''
    return obj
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

  const filter = buildExactUserFilter(trimmedLogin)

  log.debug(`Searching for user in AD for "${trimmedLogin}"`)

  const serviceClient = createLdapClient()
  /** @type {Record<string, any>[]} */
  let entries = []

  try {
    await serviceClient.bind(config.ldap.bindDn, config.ldap.bindPassword)
    entries = await searchMatchedUsers(serviceClient, config.ldap.baseDn, filter)
  } finally {
    await safeUnbind(serviceClient)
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
    await userClient.bind(bindTarget, password)
    log.info(`Successful AD authentication: ${userEntry.sAMAccountName || trimmedLogin}`)
  } catch (err) {
    if (isInvalidCredentialsError(err)) {
      log.warn(`Incorrect AD password for "${bindTarget}": ${err.message}`)
      return null
    }

    throw err
  } finally {
    await safeUnbind(userClient)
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

  const filter = buildSubstringUserFilter(trimmed)

  const serviceClient = createLdapClient()
  try {
    await serviceClient.bind(config.ldap.bindDn, config.ldap.bindPassword)
    const entries = await searchMatchedUsers(serviceClient, config.ldap.baseDn, filter, limit)
    return entries.filter((e) => e.sAMAccountName || e.mail).map(mapAdEntry)
  } finally {
    await safeUnbind(serviceClient)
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

  const filter = buildExactUserFilter(trimmed)

  const serviceClient = createLdapClient()
  try {
    await serviceClient.bind(config.ldap.bindDn, config.ldap.bindPassword)
    const entries = await searchMatchedUsers(serviceClient, config.ldap.baseDn, filter, 2)
    const matched = entries.at(0)
    if (entries.length !== 1 || !matched?.dn) return null
    return mapAdEntry(matched)
  } finally {
    await safeUnbind(serviceClient)
  }
}
