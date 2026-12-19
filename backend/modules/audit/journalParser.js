// backend/modules/audit/journalParser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Unified `journalctl --output=json` dispatcher routing service entries to
 * `drachtioParser.js`, `freeswitchParser.js`, and `nodeServiceParser.js`.
 */

import { extractDrachtioTimestampUsec, formatDrachtioMessage, isDrachtioContinuation, isDrachtioPacketStart } from './drachtioParser.js'
import { extractFreeSwitchTimestampUsec, formatFreeSwitchMessage, isFreeSwitchContinuation, isFreeSwitchPacketStart } from './freeswitchParser.js'
import { extractNodeTimestampUsec, formatNodeServiceMessage, isNodeBlockStart, isNodeStackContinuation } from './nodeServiceParser.js'

const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;]*m/g

/**
 * Determines normalized severity (`ERROR`, `WARN`, `DEBUG`, `INFO`) from syslog priority and message text.
 *
 * @param {number} priority
 * @param {string} cleanMsg
 * @returns {'ERROR'|'WARN'|'DEBUG'|'INFO'}
 */
export function detectLogLevel(priority, cleanMsg) {
  if (priority <= 3 || /\[(?:ERROR|ERR|CRIT|ALERT|EMERG)\]|UnhandledPromiseRejection|\bError:|ECONNREFUSED|status=203\/EXEC|\bFATAL\b|\bERR\b/i.test(cleanMsg)) return 'ERROR'
  if (priority === 4 || /\[WARN(?:ING)?\]|\bWARN(?:ING)?\b|DEPRECATED/i.test(cleanMsg)) return 'WARN'
  if (priority >= 7 || /\[DEBUG\]|\bDEBUG\b|\bTRACE\b/i.test(cleanMsg)) return 'DEBUG'
  return 'INFO'
}

function extractServiceTimestampUsec(/** @type {string} */ unit, /** @type {string} */ rawLine, /** @type {number} */ journalUsec) {
  if (unit === 'drachtio.service') return extractDrachtioTimestampUsec(rawLine, journalUsec)
  if (unit === 'freeswitch.service') return extractFreeSwitchTimestampUsec(rawLine, journalUsec)
  return extractNodeTimestampUsec(rawLine, journalUsec)
}

function formatServiceMessage(/** @type {string} */ unit, /** @type {string} */ text) {
  if (unit === 'drachtio.service') return formatDrachtioMessage(text)
  if (unit === 'freeswitch.service') return formatFreeSwitchMessage(text)
  return formatNodeServiceMessage(text)
}

function isMultiLineStart(/** @type {{ unit: string, level: string, message: string }} */ entry) {
  return isDrachtioPacketStart(entry) || isFreeSwitchPacketStart(entry) || isNodeBlockStart(entry)
}

function isMultiLineContinuation(/** @type {{ unit: string, timestampMs: number, message: string }} */ openBlock, /** @type {{ unit: string, timestampMs: number, message: string }} */ nextEntry) {
  return isDrachtioContinuation(openBlock, nextEntry) || isFreeSwitchContinuation(openBlock, nextEntry) || isNodeStackContinuation(openBlock, nextEntry)
}

/**
 * Parses a single `--output=json` line from `journalctl`, stripping ANSI color codes and redundant timestamps.
 *
 * @param {string} line
 * @param {string} [fallbackUnit='system']
 * @returns {{ unit: string, level: string, timestampUsec: number, timestampMs: number, timestampIso: string, message: string }|null}
 */
export function parseJournalJsonLine(line, fallbackUnit = 'system') {
  try {
    const entry = JSON.parse(line)
    const rawMsg = Array.isArray(entry.MESSAGE) ? Buffer.from(entry.MESSAGE).toString('utf8') : String(entry.MESSAGE || '')
    const strippedAnsi = rawMsg.replace(ANSI_ESCAPE_REGEX, '')
    const unit = String(entry._SYSTEMD_UNIT || entry.UNIT || fallbackUnit).trim()
    const priority = Number(entry.PRIORITY ?? 6)
    const realtimeUsec = Number(entry.__REALTIME_TIMESTAMP || 0)
    const baseUsec = realtimeUsec > 0 ? realtimeUsec : Date.now() * 1000
    const timestampUsec = extractServiceTimestampUsec(unit, strippedAnsi, baseUsec)
    const timestampMs = Math.floor(timestampUsec / 1000)
    const level = detectLogLevel(priority, strippedAnsi)

    const cleanMessage = formatNodeServiceMessage(strippedAnsi)
    if (!cleanMessage) return null

    return {
      unit,
      level,
      timestampUsec,
      timestampMs,
      timestampIso: new Date(timestampMs).toISOString(),
      message: cleanMessage,
    }
  } catch {
    return null
  }
}

/**
 * Coalesces sequential multi-line SIP/Sofia packets, banners, and Node.js stack traces, applying service formatters.
 *
 * @param {Array<{ unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }>} entries
 * @returns {Array<{ unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }>}
 */
export function coalesceParsedLogEntries(entries) {
  const ordered = entries
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => (a.entry.timestampUsec || a.entry.timestampMs * 1000) - (b.entry.timestampUsec || b.entry.timestampMs * 1000) || a.idx - b.idx)
    .map((wrapped) => wrapped.entry)

  /** @type {Array<{ unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }>} */
  const result = []
  /** @type {{ unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }|null} */
  let currentBlock = null

  const flushCurrent = () => {
    if (!currentBlock) return
    currentBlock.message = formatServiceMessage(currentBlock.unit, currentBlock.message)
    result.push(currentBlock)
    currentBlock = null
  }

  for (const entry of ordered) {
    if (currentBlock && isMultiLineContinuation(currentBlock, entry)) {
      currentBlock.message += `\n${entry.message}`
      if (entry.level === 'ERROR') currentBlock.level = 'ERROR'
      else if (entry.level === 'WARN' && currentBlock.level !== 'ERROR') currentBlock.level = 'WARN'
      continue
    }

    if (isMultiLineStart(entry)) {
      flushCurrent()
      currentBlock = { ...entry }
      continue
    }

    flushCurrent()
    result.push({ ...entry, message: formatServiceMessage(entry.unit, entry.message) })
  }

  flushCurrent()
  return result
}

/**
 * Creates a stateful real-time coalescer for `journalctl -f` SSE lines.
 *
 * @param {(entry: { unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }) => void} onEmit
 */
export function createLivePacketCoalescer(onEmit) {
  /** @type {{ unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }|null} */
  let pending = null
  /** @type {ReturnType<typeof setTimeout>|null} */
  let flushTimer = null

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!pending) return
    const block = pending
    pending = null
    block.message = formatServiceMessage(block.unit, block.message)
    onEmit(block)
  }

  function scheduleFlush() {
    if (flushTimer) clearTimeout(flushTimer)
    flushTimer = setTimeout(flush, 150)
    flushTimer.unref?.()
  }

  /** @param {{ unit: string, level: string, timestampUsec?: number, timestampMs: number, timestampIso: string, message: string }} entry */
  function push(entry) {
    if (pending && isMultiLineContinuation(pending, entry)) {
      pending.message += `\n${entry.message}`
      if (entry.level === 'ERROR') pending.level = 'ERROR'
      else if (entry.level === 'WARN' && pending.level !== 'ERROR') pending.level = 'WARN'
      scheduleFlush()
      return
    }

    if (isMultiLineStart(entry)) {
      flush()
      pending = { ...entry }
      scheduleFlush()
      return
    }

    flush()
    onEmit({ ...entry, message: formatServiceMessage(entry.unit, entry.message) })
  }

  function close() {
    flush()
  }

  return { push, close }
}
