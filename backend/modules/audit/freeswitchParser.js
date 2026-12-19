// backend/modules/audit/freeswitchParser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Dedicated timestamp extractor, log normalizer, and Sofia SIP / ASCII banner coalescer
 * for `freeswitch.service`.
 */

import { formatDrachtioMessage } from './drachtioParser.js'

const FS_SIP_START_REGEX = /^(?:send|recv)\s+\d+\s+bytes\s+(?:to|from)\s+(?:udp|tcp|tls)\//i
const FS_SIP_CONT_REGEX = /^(?:(?:INVITE|ACK|BYE|CANCEL|OPTIONS|REGISTER|PRACK|UPDATE|INFO|NOTIFY|SUBSCRIBE|REFER|MESSAGE)\s+sips?:|SIP\/2\.0\s+\d{3}|[A-Za-z0-9-]+:\s*|[vosiuepcbzktrma]=|--[A-Za-z0-9_.-]+|\x3c\?xml|\x3c\/?(?:recording|participant|stream|session)\b|-{4,})/i
const FS_BANNER_LINE_REGEX = /^[+|.].*[+|.]$/s

/**
 * Extracts microsecond epoch timestamp from FreeSWITCH console lines (`YYYY-MM-DD HH:MM:SS.uuuuuu`).
 *
 * @param {string} rawLine
 * @param {number} journalUsec
 * @returns {number}
 */
export function extractFreeSwitchTimestampUsec(rawLine, journalUsec) {
  const match = rawLine.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\.(\d{1,6})\b/)
  if (!match) return journalUsec

  const fracUsec = Number(String(match.at(3) || '0').padEnd(6, '0'))
  const baseSecMs = Math.floor(journalUsec / 1_000_000) * 1000
  const deltaUsec = baseSecMs * 1000 + fracUsec - journalUsec
  if (2_000_000 >= Math.abs(deltaUsec)) {
    return baseSecMs * 1000 + fracUsec
  }
  return journalUsec
}

/**
 * Cleans a `freeswitch.service` console/journal line into a readable event string.
 *
 * @param {string} rawText
 * @returns {string}
 */
export function formatFreeSwitchMessage(rawText) {
  let text = String(rawText || '').trim()

  if (FS_BANNER_LINE_REGEX.test(text)) {
    return text
  }

  const uuidPrefixMatch = text.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(.*)$/i)
  const channelUuid = uuidPrefixMatch ? uuidPrefixMatch.at(1) : ''
  if (uuidPrefixMatch) {
    text = String(uuidPrefixMatch.at(2) || '').trim()
  }

  text = text
    .replace(/^\d+(?:\.\d+)?%\s+/, '')
    .replace(/^\[\s*(?:EMERG|ALERT|CRIT|ERR|ERROR|WARNING|WARN|NOTICE|INFO|DEBUG|CONSOLE)\s*\]\s*/i, '')
    .replace(/^[a-zA-Z0-9_.-]+\.(?:c|cpp|h):\d+\s+/, '')
    .trim()

  if (FS_SIP_START_REGEX.test(text) || /\b(?:SIP\/2\.0|INVITE|OPTIONS|BYE|ACK)\b/.test(text)) {
    text = formatDrachtioMessage(text)
  }

  if (channelUuid && !text.toLowerCase().includes(channelUuid.toLowerCase())) {
    return `[${channelUuid}] ${text}`
  }
  return text
}

/**
 * Checks whether a `freeswitch.service` line starts a multi-line Sofia SIP wire trace or ASCII startup banner.
 *
 * @param {{ unit: string, message: string }} entry
 * @returns {boolean}
 */
export function isFreeSwitchPacketStart(entry) {
  if (entry.unit !== 'freeswitch.service') return false
  return FS_SIP_START_REGEX.test(entry.message) || FS_BANNER_LINE_REGEX.test(entry.message.trim())
}

/**
 * Determines whether a subsequent `freeswitch.service` line belongs to an open Sofia SIP dump or ASCII banner.
 *
 * @param {{ unit: string, timestampMs: number, message: string }} openPacket
 * @param {{ unit: string, timestampMs: number, message: string }} nextEntry
 * @returns {boolean}
 */
export function isFreeSwitchContinuation(openPacket, nextEntry) {
  if (openPacket.unit !== 'freeswitch.service' || nextEntry.unit !== 'freeswitch.service') return false
  if (Math.abs(nextEntry.timestampMs - openPacket.timestampMs) >= 1501) return false

  const openTrimmed = openPacket.message.trim()
  const nextTrimmed = nextEntry.message.trim()
  if (FS_BANNER_LINE_REGEX.test(openTrimmed)) {
    return FS_BANNER_LINE_REGEX.test(nextTrimmed)
  }

  if (FS_SIP_START_REGEX.test(nextTrimmed)) return false
  return FS_SIP_CONT_REGEX.test(nextTrimmed)
}
