// backend/modules/siprec/xmlHelper.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Shared XML parsing, array normalization, XML/SQL escaping,
 * and HTTP Basic Auth header helpers used across SIPREC, CUCM AXL, and CMS integrations.
 */

import { XMLParser } from 'fast-xml-parser'

/**
 * Instantiates a configured `fast-xml-parser` `XMLParser` with namespace prefixes stripped
 * and XML attributes preserved under `@_`.
 *
 * @param {import('fast-xml-parser').X2jOptions} [extraOptions={}] - Optional parser overrides.
 * @returns {XMLParser}
 */
export function createXmlParser(extraOptions = {}) {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    removeNSPrefix: true,
    trimValues: true,
    parseTagValue: false,
    ...extraOptions,
  })
}

/**
 * Normalizes a parsed XML node value (single object, primitive, `null`/`undefined`, or array) into an array.
 *
 * @template T
 * @param {T|T[]|null|undefined|''} value
 * @returns {T[]}
 */
export function toArray(value) {
  if (value === undefined || value === null || value === '') {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

/**
 * Escapes the five predefined XML entities (`&`, `<`, `>`, `"`, `'`) in text or attribute values.
 *
 * @param {any} value
 * @returns {string}
 */
export function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/**
 * Strips NUL bytes and doubles single quotes for Informix/ANSI SQL string literals.
 *
 * @param {any} value
 * @returns {string}
 */
export function escapeSqlString(value) {
  return String(value ?? '')
    .replaceAll('\0', '')
    .replaceAll("'", "''")
}

/**
 * Alias for `escapeSqlString`.
 *
 * @param {any} value
 * @returns {string}
 */
export function escapeSqlLiteral(value) {
  return escapeSqlString(value)
}

/**
 * Encodes `username:password` into an HTTP `Basic <base64>` Authorization header value.
 *
 * @param {string} username
 * @param {string} password
 * @returns {string}
 */
export function buildBasicAuthHeader(username, password) {
  const token = Buffer.from(`${username}:${password}`).toString('base64')
  return `Basic ${token}`
}
