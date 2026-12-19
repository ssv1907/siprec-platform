// backend/modules/siprec/cubeSdpHelper.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Pure SDP parsing, stream splitting/merging, and CME/CUBE participant
 * direction resolution helpers for dual-stream SIPREC sessions.
 */

import { expandCmeExtensionDn, extractGatewayIp } from './cmeGatewayCache.js'
import { getHeaderCaseInsensitive } from './siprecMimeHelper.js'

/**
 * Parses an SDP payload into its session-level header lines and an array of `m=` media sections.
 *
 * @param {string} sdp - Raw SDP string.
 * @returns {{ sessionLines: string[], mediaSections: Array<{ mediaLine: string, lines: string[], label: string }> }}
 */
export function parseSdpMediaSections(sdp) {
  const rawLines = String(sdp || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  /** @type {string[]} */
  const sessionLines = []
  /** @type {Array<{ mediaLine: string, lines: string[], label: string }>} */
  const mediaSections = []
  /** @type {{ mediaLine: string, lines: string[], label: string } | null} */
  let currentMedia = null

  for (const line of rawLines) {
    if (line.startsWith('m=')) {
      currentMedia = { mediaLine: line, lines: [line], label: '' }
      mediaSections.push(currentMedia)
      continue
    }

    if (!currentMedia) {
      sessionLines.push(line)
    } else {
      currentMedia.lines.push(line)
      if (line.startsWith('a=label:')) {
        currentMedia.label = line.slice('a=label:'.length).trim()
      }
    }
  }

  return { sessionLines, mediaSections }
}

/**
 * Checks whether an incoming SDP contains two or more active `m=audio` streams.
 *
 * @param {string} sdp - Raw SDP string.
 * @returns {boolean}
 */
export function isDualStreamAudioSdp(sdp) {
  const { mediaSections } = parseSdpMediaSections(sdp)
  const audioSections = mediaSections.filter((m) => m.mediaLine.startsWith('m=audio '))
  return audioSections.length >= 2
}

/**
 * Checks whether a SIPREC participant represents an internal CME/CUCM extension
 * (either short 2–5 digit DN before prefix expansion, or expanded via `cme_gateways`).
 *
 * @param {{ dn?: string, _wasShortCmeExt?: boolean }} participant
 * @returns {boolean}
 */
function isInternalExtensionParticipant(participant) {
  if (participant?._wasShortCmeExt) return true
  const dn = String(participant?.dn || '').replace(/\D/g, '')
  return dn.length >= 2 && dn.length <= 5
}

/**
 * Expands short internal CME DNs using the gateway IP prefix rule from `cme_gateways`
 * and resolves directional leg mapping (`nearend` = internal employee, `farend` = external party).
 *
 * @param {any} req - Incoming SIP `INVITE` request.
 * @param {string} sipCallId - SIP `Call-ID` header value.
 * @param {any} metadata - Parsed SIPREC XML metadata.
 * @returns {{ normalizedMetadata: any, legRoleByLabel: Map<string, 'nearend'|'farend'>, gatewayIp: string }}
 */
export function normalizeCubeCallDirectionAndRoles(req, sipCallId, metadata) {
  const fromHeader = getHeaderCaseInsensitive(req, 'From')
  const gatewayIp = extractGatewayIp(sipCallId, fromHeader)
  const rawParticipants = Array.isArray(metadata?.participants) ? metadata.participants : []
  const streams = Array.isArray(metadata?.streams) ? metadata.streams : []

  const expandedParticipants = rawParticipants.map((p) => {
    const rawDn = String(p.dn || '').trim()
    const expandedDn = expandCmeExtensionDn(rawDn, gatewayIp)
    const wasShortCmeExt = expandedDn !== rawDn
    return {
      ...p,
      dn: expandedDn,
      _wasShortCmeExt: wasShortCmeExt,
    }
  })

  /** @type {Map<string, 'nearend'|'farend'>} */
  const legRoleByLabel = new Map()

  for (const s of streams) {
    const lbl = String(s.label || '').trim()
    if (!lbl) continue
    const sender = expandedParticipants.find((p) => Array.isArray(p.sendStreams) && p.sendStreams.includes(String(s.streamId)))
    if (sender) {
      legRoleByLabel.set(lbl, isInternalExtensionParticipant(sender) ? 'nearend' : 'farend')
    }
  }

  const orderedParticipants = expandedParticipants.map((p, idx) => {
    const isInternal = isInternalExtensionParticipant(p)
    const role = expandedParticipants.length === 2 ? (isInternal ? 'near_end' : 'far_end') : idx === 0 ? 'near_end' : 'far_end'
    const cleanParticipant = { ...p, channelRole: role }
    delete cleanParticipant._wasShortCmeExt
    return cleanParticipant
  })

  return {
    normalizedMetadata: {
      ...metadata,
      participants: orderedParticipants,
    },
    legRoleByLabel,
    gatewayIp,
  }
}

/**
 * Splits a multi-stream SDP offer into individual single-stream SDP offers (`nearend` / `farend`).
 *
 * @param {string} sdp - Multi-stream SDP offer from Cisco CUBE.
 * @param {Map<string, 'nearend'|'farend'>} legRoleByLabel - Resolved stream label to leg role mapping.
 * @returns {Array<{ legLabel: 'nearend'|'farend', streamLabel: string, singleSdp: string }>}
 */
export function buildSingleStreamOffers(sdp, legRoleByLabel) {
  const { sessionLines, mediaSections } = parseSdpMediaSections(sdp)
  const audioSections = mediaSections.filter((m) => m.mediaLine.startsWith('m=audio '))

  return audioSections.slice(0, 2).map((section, idx) => {
    const lbl = section.label || String(idx + 1)
    const mappedRole = legRoleByLabel.get(lbl)
    const fallbackRole = lbl === '2' || (lbl !== '1' && idx === 1) ? 'nearend' : 'farend'
    const legLabel = mappedRole || fallbackRole
    const singleSdp = `${[...sessionLines, ...section.lines].join('\r\n')}\r\n`
    return {
      legLabel,
      streamLabel: lbl,
      singleSdp,
    }
  })
}

/**
 * Merges two single-stream SDP answers returned by FreeSWITCH into a dual-stream SDP answer.
 *
 * @param {string} firstFsSdp - SDP answer from the first FreeSWITCH UAC leg.
 * @param {string} secondFsSdp - SDP answer from the second FreeSWITCH UAC leg.
 * @returns {string}
 */
export function mergeFsSdpAnswers(firstFsSdp, secondFsSdp) {
  const firstParsed = parseSdpMediaSections(firstFsSdp)
  const secondParsed = parseSdpMediaSections(secondFsSdp)

  const firstAudio = firstParsed.mediaSections.find((m) => m.mediaLine.startsWith('m=audio '))
  const secondAudio = secondParsed.mediaSections.find((m) => m.mediaLine.startsWith('m=audio '))

  if (!firstAudio || !secondAudio) {
    throw new Error('FreeSWITCH SDP answer missing m=audio section during dual-stream merge')
  }

  const firstSessionConn = firstParsed.sessionLines.find((l) => l.startsWith('c='))
  const secondSessionConn = secondParsed.sessionLines.find((l) => l.startsWith('c='))

  const firstMediaLines = firstAudio.lines.some((l) => l.startsWith('c=')) || !firstSessionConn ? firstAudio.lines : [firstAudio.mediaLine, firstSessionConn, ...firstAudio.lines.slice(1)]
  const secondMediaLines = secondAudio.lines.some((l) => l.startsWith('c=')) || !secondSessionConn ? secondAudio.lines : [secondAudio.mediaLine, secondSessionConn, ...secondAudio.lines.slice(1)]

  return `${[...firstParsed.sessionLines, ...firstMediaLines, ...secondMediaLines].join('\r\n')}\r\n`
}
