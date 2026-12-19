// backend/modules/audit/drachtioParser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Dedicated timestamp extractor, formatter, and multi-line SIP/SDP/XML coalescer
 * for `drachtio.service`.
 */

const SIP_PACKET_START_REGEX = /^(?:send|recv)\s+\d+\s+bytes\s+(?:to|from)\s+(?:udp|tcp|tls)\//i
const SIP_HEADER_OR_SDP_REGEX = /^(?:(?:INVITE|ACK|BYE|CANCEL|OPTIONS|REGISTER|PRACK|UPDATE|INFO|NOTIFY|SUBSCRIBE|REFER|MESSAGE)\s+sips?:|SIP\/2\.0\s+\d{3}|[A-Za-z0-9-]+:\s*|[vosiuepcbzktrma]=|--[A-Za-z0-9_.-]+|\x3c\?xml|\x3c\/?(?:recording|participant|stream|session)\b)/i

/**
 * Extracts microsecond epoch timestamp from Drachtio wire dump lines (`at HH:MM:SS.uuuuuu:`).
 *
 * @param {string} rawLine
 * @param {number} journalUsec
 * @returns {number}
 */
export function extractDrachtioTimestampUsec(rawLine, journalUsec) {
  const match = rawLine.match(/\bat\s+(\d{2}):(\d{2}):(\d{2})\.(\d{6}):/)
  if (!match) return journalUsec

  const sec = Number(match.at(3))
  const usec = Number(match.at(4))
  const journalSec = Math.floor(journalUsec / 1_000_000)
  const journalSecOfMin = journalSec % 60
  let secDiff = sec - journalSecOfMin
  if (Math.max(secDiff, 31) === secDiff) secDiff -= 60
  if (Math.min(secDiff, -31) === secDiff) secDiff += 60
  const adjustedSec = journalSec + secDiff
  return adjustedSec * 1_000_000 + usec
}

/**
 * Formats a coalesced Drachtio SIP wire packet so the transport banner, request/status line,
 * SIP headers, and SDP attributes each render on their own line.
 *
 * @param {string} rawText
 * @returns {string}
 */
export function formatDrachtioMessage(rawText) {
  let text = String(rawText || '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim()

  if (!SIP_PACKET_START_REGEX.test(text) && !/\b(?:SIP\/2\.0|INVITE|OPTIONS|BYE|ACK)\b/.test(text)) {
    return text
  }

  text = text.replace(
    /^((?:send|recv)\s+\d+\s+bytes\s+(?:to|from)\s+[^\r\n]+?:\d{2}:\d{2}(?:\.\d+)?:)\s+/i,
    '$1\n',
  )

  text = text.replace(
    /\s+((?:INVITE|ACK|BYE|CANCEL|OPTIONS|REGISTER|PRACK|UPDATE|INFO|NOTIFY|SUBSCRIBE|REFER|MESSAGE)\s+sips?:[^\s]+\s+SIP\/2\.0|SIP\/2\.0\s+\d{3}\s+[^\r\n]+)/g,
    '\n$1',
  )

  text = text.replace(
    /\s+((?:Via|Max-Forwards|From|To|Call-ID|CSeq|Contact|Content-Type|Content-Length|User-Agent|Allow|Supported|Require|Session-Expires|Min-SE|P-Asserted-Identity|Remote-Party-ID|Record-Route|Route|Reason|Server|Accept|Expires|Date|Timestamp):)/g,
    '\n$1',
  )

  text = text.replace(/\s+([vosctbma]=[^\s]+)/g, '\n$1')

  return text
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
}

/**
 * Checks whether a `drachtio.service` line starts a multi-line SIP packet dump.
 *
 * @param {{ unit: string, message: string }} entry
 * @returns {boolean}
 */
export function isDrachtioPacketStart(entry) {
  return entry.unit === 'drachtio.service' && SIP_PACKET_START_REGEX.test(entry.message)
}

/**
 * Determines whether a subsequent `drachtio.service` line belongs to an open SIP packet dump.
 *
 * @param {{ unit: string, timestampMs: number, message: string }} openPacket
 * @param {{ unit: string, timestampMs: number, message: string }} nextEntry
 * @returns {boolean}
 */
export function isDrachtioContinuation(openPacket, nextEntry) {
  if (openPacket.unit !== 'drachtio.service' || nextEntry.unit !== 'drachtio.service') return false
  if (Math.abs(nextEntry.timestampMs - openPacket.timestampMs) >= 1501) return false
  if (SIP_PACKET_START_REGEX.test(nextEntry.message)) return false
  return SIP_HEADER_OR_SDP_REGEX.test(nextEntry.message)
}
