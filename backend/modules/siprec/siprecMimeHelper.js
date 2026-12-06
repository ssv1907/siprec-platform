// backend/modules/siprec/siprecMimeHelper.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview MIME multipart body splitter, SIP header/URI extractors, and recursive
 * vendor-extension (`<extensiondata>`) parser for RFC 7865 SIPREC metadata payloads.
 */

/**
 * Reads a SIP or HTTP header value case-insensitively from a request object.
 *
 * @param {{ get?: (name: string) => any, headers?: Record<string, any> }|null|undefined} req
 * @param {string} headerName
 * @returns {string}
 */
export function getHeaderCaseInsensitive(req, headerName) {
  if (!req) return ''
  if (typeof req.get === 'function') {
    const direct = req.get(headerName)
    if (direct) return String(direct)
  }
  const target = String(headerName || '').toLowerCase()
  const headers = req.headers || {}
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value !== undefined && value !== null) {
      return Array.isArray(value) ? String(value.at(0) || '') : String(value)
    }
  }
  return ''
}

/** Extracts the MIME boundary token from a `Content-Type: multipart/mixed; boundary=...` header. */
function extractBoundary(contentTypeHeader) {
  if (!contentTypeHeader) return null
  const match = String(contentTypeHeader).match(/boundary\s*=\s*"?([^";\s]+)"?/i)
  return match?.at(1) || null
}

/**
 * Splits a SIPREC `INVITE` or `re-INVITE` body into its `application/sdp` and
 * `application/rs-metadata+xml` sections (supports both `multipart/mixed` and single-part bodies).
 *
 * @param {string} rawBody - Raw SIP message payload.
 * @param {string} contentTypeHeader - Value of the `Content-Type` header.
 * @returns {{ sdp: string, metadataXml: string }}
 */
export function splitSiprecBody(rawBody, contentTypeHeader) {
  const body = String(rawBody || '')
  if (!body.trim()) {
    return { sdp: '', metadataXml: '' }
  }

  const boundary = extractBoundary(contentTypeHeader)
  if (!boundary) {
    const trimmed = body.trim()
    if (trimmed.startsWith('v=')) return { sdp: trimmed, metadataXml: '' }
    if (trimmed.startsWith('<')) return { sdp: '', metadataXml: trimmed }
    return { sdp: '', metadataXml: '' }
  }

  const delimiter = `--${boundary}`
  const rawParts = body.split(delimiter)
  let sdp = ''
  let metadataXml = ''

  for (const part of rawParts) {
    const trimmedPart = part.trim()
    if (!trimmedPart || trimmedPart === '--') continue

    const splitIdx = trimmedPart.search(/\r?\n\r?\n/)
    if (splitIdx === -1) continue

    const partHeaders = trimmedPart.slice(0, splitIdx).toLowerCase()
    const partBody = trimmedPart
      .slice(splitIdx)
      .replace(/^\r?\n\r?\n/, '')
      .trim()

    if (partHeaders.includes('application/sdp')) {
      sdp = partBody
    } else if (partHeaders.includes('application/rs-metadata')) {
      metadataXml = partBody
    }
  }

  return { sdp, metadataXml }
}

/**
 * Extracts the user/directory-number portion from a `sip:`, `sips:`, or `tel:` URI.
 *
 * @param {string} uri - Raw SIP/TEL URI (e.g., `'sip:1024@10.0.0.1'`).
 * @returns {string}
 */
export function extractUserFromUri(uri) {
  if (!uri) return ''
  const str = String(uri).trim()
  const match = str.match(/^(?:sips?|tel):([^@;>\s]+)/i)
  return match?.at(1) || str.replace(/^<|>$/g, '')
}

/**
 * Recursively walks parsed XML `<extensiondata>` nodes to extract Cisco CUCM and CMS
 * vendor-specific attributes (`deviceName`, `isFocus`, `callType`, `cmsCallId`, `cmsSpaceUri`, `callCorrelator`).
 *
 * @param {any} extNode - Parsed XML node or array of nodes under `<extensiondata>`.
 * @returns {{
 *   deviceName: string,
 *   isFocus: boolean,
 *   callType: string,
 *   cmsCallId: string,
 *   cmsSpaceUri: string,
 *   callCorrelator: string,
 *   raw: Object
 * }}
 */
export function extractExtensionData(extNode) {
  const result = { deviceName: '', isFocus: false, callType: '', cmsCallId: '', cmsSpaceUri: '', callCorrelator: '', raw: {} }
  if (!extNode || typeof extNode !== 'object') return result
  result.raw = extNode

  /** @param {any} node */
  function walk(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    for (const [key, val] of Object.entries(node)) {
      const lowerKey = key.toLowerCase()
      if (typeof val === 'boolean' || typeof val === 'string' || typeof val === 'number') {
        const strVal = String(val).trim()
        if (!strVal) continue
        if (lowerKey.includes('devicename') && !result.deviceName) result.deviceName = strVal
        else if (lowerKey.includes('isfocus') && (val === true || strVal.toLowerCase() === 'true')) result.isFocus = true
        else if (lowerKey.includes('calltype') && !result.callType) result.callType = strVal
        else if ((lowerKey === 'callid' || lowerKey.includes('cmscallid')) && !result.cmsCallId) result.cmsCallId = strVal
        else if ((lowerKey.includes('spaceuri') || lowerKey.includes('cospaceuri')) && !result.cmsSpaceUri) result.cmsSpaceUri = strVal
        else if (lowerKey.includes('correlator') && !result.callCorrelator) result.callCorrelator = strVal
      } else if (typeof val === 'object') {
        walk(val)
      }
    }
  }

  walk(extNode)
  return result
}
