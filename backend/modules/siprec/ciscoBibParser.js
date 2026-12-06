// backend/modules/siprec/ciscoBibParser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Parser for Cisco Unified Communications Manager (CUCM) Built-in-Bridge (BiB)
 * SIP `From` and `Remote-Party-ID` URI parameters (`x-nearend`, `x-farend`, `x-refci`, `x-farendrefci`, `isfocus`).
 * Extracts near/far endpoints, constructs deterministic cluster call correlation keys,
 * and orders participants by call direction (`calling` vs `called`).
 */

/**
 * Builds a canonical cluster-wide call correlation key from local and remote CUCM Call Identifiers (`x-refci`, `x-farendrefci`).
 * Sorts numeric/string IDs lexicographically so both legs of a BiB call produce the identical key.
 */
function buildClusterCallKey(refCi, farendRefCi) {
  const a = String(refCi || '')
    .replace(/^ci/i, '')
    .trim()
  const b = String(farendRefCi || '')
    .replace(/^ci/i, '')
    .trim()
  if (!a || !b) return ''
  return a <= b ? `cucm_call_${a}_${b}` : `cucm_call_${b}_${a}`
}

/** Extracts `party=calling` or `party=called` direction from a SIP `Remote-Party-ID` header. */
function extractPartyDirection(remotePartyIdHeader) {
  const raw = String(remotePartyIdHeader || '').toLowerCase()
  if (raw.includes('party=called')) return 'called'
  if (raw.includes('party=calling')) return 'calling'
  return ''
}

/**
 * Parses Cisco BiB proprietary URI parameters from a SIPREC `INVITE` `From` header
 * (and optional `Remote-Party-ID` header). Returns `null` if no Cisco BiB markers are present.
 *
 * @param {string} fromHeader - Raw SIP `From` header value.
 * @param {string} [remotePartyIdHeader=''] - Optional SIP `Remote-Party-ID` header value.
 * @returns {{
 *   streamLeg: 'nearend'|'farend'|'',
 *   xSessionId: string,
 *   refCi: string,
 *   farendRefCi: string,
 *   nearAddr: string,
 *   nearDevice: string,
 *   farAddr: string,
 *   farDevice: string,
 *   isFocus: boolean,
 *   clusterCallKey: string,
 *   partyDirection: 'calling'|'called'|'',
 *   participants: Array<{
 *     participantId: string,
 *     aor: string,
 *     dn: string,
 *     displayName: string,
 *     deviceName: string,
 *     role: 'nearend'|'farend',
 *     sendStreams: string[],
 *     recvStreams: string[]
 *   }>,
 *   warnings: string[]
 * }|null}
 */
export function parseCiscoBibFromHeader(fromHeader, remotePartyIdHeader = '') {
  const raw = String(fromHeader || '')
  if (!raw) return null

  const displayMatch = raw.match(/^\s*"([^"]+)"/)
  const nearDisplayName = displayMatch?.at(1)?.trim() || ''

  const uriMatch = raw.match(/<([^>]+)>/)
  const uriBody = uriMatch?.at(1) || raw
  const parts = uriBody.split(';').slice(1)

  /** @type {Record<string, any>} */
  const params = {}
  for (const part of parts) {
    const eqIdx = part.indexOf('=')
    if (eqIdx === -1) {
      const flag = part.trim().toLowerCase()
      if (flag) params[flag] = true
    } else {
      const key = part.slice(0, eqIdx).trim().toLowerCase()
      const val = part.slice(eqIdx + 1).trim()
      if (key) params[key] = val
    }
  }

  const streamLeg = params['x-nearend'] ? 'nearend' : params['x-farend'] ? 'farend' : ''
  const xSessionId = params['x-sessionid'] || ''
  const nearAddr = params['x-nearendaddr'] || ''
  const nearDevice = params['x-nearenddevice'] || ''
  const farAddr = params['x-farendaddr'] || ''
  const farDevice = params['x-farenddevice'] || ''
  const refCi = params['x-refci'] || ''
  const farendRefCi = params['x-farendrefci'] || ''
  const isFocus = Boolean(params['isfocus'])

  if (!streamLeg && !xSessionId && !refCi && !nearAddr && !farAddr && !isFocus) {
    return null
  }

  /** @type {string[]} */
  const warnings = []
  if (!streamLeg) warnings.push('missing leg marker (x-nearend / x-farend)')
  if (!xSessionId) warnings.push('missing x-sessionid')
  if (!nearAddr && !nearDevice) warnings.push('missing x-nearendaddr and x-nearenddevice')
  if (!farAddr && !farDevice) warnings.push('missing x-farendaddr and x-farenddevice')
  if (isFocus && !farAddr) warnings.push('isfocus flag present, but x-farendaddr missing for bridgeId formation')

  const nearParticipant =
    nearAddr || nearDevice
      ? {
          participantId: `nearend-${nearAddr || nearDevice}`,
          aor: nearAddr ? `sip:${nearAddr}` : '',
          dn: nearAddr,
          displayName: nearDisplayName,
          deviceName: nearDevice,
          role: /** @type {'nearend'} */ ('nearend'),
          sendStreams: ['nearend'],
          recvStreams: [],
        }
      : null

  const farParticipant =
    farAddr || farDevice
      ? {
          participantId: `farend-${farAddr || farDevice}`,
          aor: farAddr ? `sip:${farAddr}` : '',
          dn: farAddr,
          displayName: '',
          deviceName: farDevice,
          role: /** @type {'farend'} */ ('farend'),
          sendStreams: ['farend'],
          recvStreams: [],
        }
      : null

  // Place the calling party first so caller_dn / callee_dn resolution aligns with call direction
  const partyDir = extractPartyDirection(remotePartyIdHeader)
  const orderedRaw = partyDir === 'called' ? [farParticipant, nearParticipant] : [nearParticipant, farParticipant]
  const participants = orderedRaw.filter(Boolean)

  return {
    streamLeg,
    xSessionId,
    refCi,
    farendRefCi,
    nearAddr,
    nearDevice,
    farAddr,
    farDevice,
    isFocus,
    clusterCallKey: buildClusterCallKey(refCi, farendRefCi),
    partyDirection: partyDir,
    participants,
    warnings,
  }
}
