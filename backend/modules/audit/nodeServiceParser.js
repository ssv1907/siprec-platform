// backend/modules/audit/nodeServiceParser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Parser and multi-line stack-trace coalescer for Node.js (`siprec-*`)
 * and C++ inference (`whisper-server`, `llama-server`) systemd units.
 */

const NODE_UNITS = new Set(['siprec-api.service', 'siprec-worker.service', 'siprec-ingest.service', 'siprec-frontend.service', 'whisper-server.service', 'llama-server.service'])

const STACK_FRAME_REGEX = /^(?:at\s+|Caused by:|Node\.js v\d|\s*\^\s*$|code:\s*'|[A-Za-z]*Error:)/

/**
 * Extracts microsecond epoch timestamp from Node.js ISO UTC prefixes (`2026-12-18T17:33:55.019Z`).
 *
 * @param {string} rawLine
 * @param {number} journalUsec
 * @returns {number}
 */
export function extractNodeTimestampUsec(rawLine, journalUsec) {
  const isoMatch = rawLine.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\b/)
  if (!isoMatch) return journalUsec

  const parsedMs = Date.parse(String(isoMatch.at(1) || ''))
  return Number.isFinite(parsedMs) ? parsedMs * 1000 : journalUsec
}

/**
 * Strips redundant ISO UTC / local date prefixes and bracketed severity tags from Node.js/AI logs.
 *
 * @param {string} rawText
 * @returns {string}
 */
export function formatNodeServiceMessage(rawText) {
  return String(rawText || '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\s+\[\s*(?:ERROR|ERR|CRIT|WARN|WARNING|NOTICE|INFO|DEBUG)\s*\]\s*/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+(?:\[\s*(?:ERROR|ERR|CRIT|WARN|WARNING|NOTICE|INFO|DEBUG)\s*\]\s*)?/i, '')
    .trim()
}

/**
 * Checks whether a Node.js/AI entry can start a multi-line error/stack block.
 *
 * @param {{ unit: string, level: string, message: string }} entry
 * @returns {boolean}
 */
export function isNodeBlockStart(entry) {
  if (!NODE_UNITS.has(entry.unit)) return false
  return entry.level === 'ERROR' || /\b(?:Error|Exception|UnhandledPromiseRejection)\b/.test(entry.message)
}

/**
 * Determines whether a subsequent line from the same Node.js unit is a stack-trace continuation.
 *
 * @param {{ unit: string, timestampMs: number, message: string }} openEntry
 * @param {{ unit: string, timestampMs: number, message: string }} nextEntry
 * @returns {boolean}
 */
export function isNodeStackContinuation(openEntry, nextEntry) {
  if (!NODE_UNITS.has(openEntry.unit) || openEntry.unit !== nextEntry.unit) return false
  if (Math.abs(nextEntry.timestampMs - openEntry.timestampMs) > 1000) return false
  return STACK_FRAME_REGEX.test(nextEntry.message.trim())
}
