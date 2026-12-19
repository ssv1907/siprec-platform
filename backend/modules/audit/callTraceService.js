// backend/modules/audit/callTraceService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Per-call journald log tracer (`traceCallSystemLogs`).
 * Queries call identifiers from PostgreSQL (`id`, `siprec_session_id`, `cucm_call_id`,
 * `cms_call_id`, `work_wav_path`) and collects chronological, non-deduplicated log lines
 * across all monitored systemd units within the call's exact time window, transitively
 * correlating SIP `Call-ID`s, FreeSWITCH channel UUIDs, and Whisper/LLM inference steps.
 */

import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { coalesceParsedLogEntries, parseJournalJsonLine } from './journalParser.js'
import { fetchServicesStatuses, MONITORED_SERVICES } from './systemLogsService.js'

const execFileAsync = promisify(execFile)
const log = createLogger('CALL-TRACE')

/** Formats epoch milliseconds into a `YYYY-MM-DD HH:MM:SS UTC` string for `journalctl`. */
function formatJournalUtcTimestamp(/** @type {number} */ ms) {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
}

/**
 * Extracts `[startMs, endMs]` execution windows from worker step logs (`[4/5] ... Whisper` and `[5/5] ... LLM`).
 *
 * @param {Array<{ unit: string, timestampMs: number, message: string }>} workerEntries
 * @param {RegExp} startPattern
 * @returns {Array<{ startMs: number, endMs: number }>}
 */
function extractStepWindows(workerEntries, startPattern) {
  /** @type {Array<{ startMs: number, endMs: number }>} */
  const windows = []
  for (let i = 0; workerEntries.length - 1 >= i; i += 1) {
    const entry = workerEntries.at(i)
    if (!entry || !startPattern.test(entry.message)) continue
    let endMs = entry.timestampMs + 10 * 60 * 1000
    for (let j = i + 1; workerEntries.length - 1 >= j; j += 1) {
      const nextEntry = workerEntries.at(j)
      if (nextEntry && /\[[1-5]\/5\]|Processing call \d+ completed|Processing call \d+ failed/i.test(nextEntry.message)) {
        endMs = nextEntry.timestampMs + 500
        break
      }
    }
    windows.push({ startMs: entry.timestampMs - 500, endMs })
  }
  return windows
}

/** Extracts all UUIDs and `token@host` SIP Call-IDs from a log message into `targetSet`. */
function harvestIdentifiers(/** @type {string} */ msg, /** @type {Set<string>} */ targetSet) {
  const uuidRegex = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
  const sipCallIdRegex = /\b([a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+)\b/g

  const uuids = msg.match(uuidRegex) || []
  for (const u of uuids) {
    targetSet.add(u.toLowerCase())
  }

  let m
  while ((m = sipCallIdRegex.exec(msg)) !== null) {
    const candidate = String(m.at(1) || '').toLowerCase()
    const localPart = candidate.split('@').at(0) || ''
    if (localPart.length >= 6 && !/^\d+$/.test(localPart)) {
      targetSet.add(candidate)
    }
  }
}

/**
 * Traces all journald log entries related to a specific call ID across all monitored systemd units.
 *
 * @param {number} callId - Numeric primary key in `calls`.
 * @returns {Promise<{
 *   call: {
 *     id: number,
 *     callType: string|null,
 *     callerDn: string|null,
 *     calleeDn: string|null,
 *     status: string|null,
 *     startedAt: string|null,
 *     endedAt: string|null,
 *     siprecSessionId: string|null
 *   },
 *   services: Array<{ unit: string, label: string, state: string }>,
 *   items: Array<Object>
 * }|null>}
 */
export async function traceCallSystemLogs(callId) {
  const callRes = await query(
    `SELECT id, siprec_session_id, cucm_call_id, cms_call_id, call_type, caller_dn, callee_dn, status, started_at, ended_at, work_wav_path
     FROM calls
     WHERE id = $1`,
    [callId],
  )
  const call = callRes.rows.at(0)
  if (!call) return null

  const startedMs = call.started_at ? Date.parse(call.started_at) : Date.now() - 3_600_000
  const endedMs = call.ended_at ? Date.parse(call.ended_at) : Date.now()
  const sinceStr = formatJournalUtcTimestamp(startedMs - 2 * 60 * 1000)
  const untilStr = formatJournalUtcTimestamp(Math.min(Date.now() + 60_000, endedMs + 45 * 60 * 1000))

  /** @type {Set<string>} */
  const tokens = new Set()
  const addToken = (/** @type {any} */ val) => {
    const str = String(val || '').trim()
    if (str.length >= 4) tokens.add(str)
  }

  addToken(call.siprec_session_id)
  if (call.siprec_session_id) {
    addToken(String(call.siprec_session_id).replace(/[^a-zA-Z0-9_-]/g, '_'))
  }
  addToken(call.cucm_call_id)
  addToken(call.cms_call_id)
  if (call.work_wav_path) {
    const base = path.basename(String(call.work_wav_path), path.extname(String(call.work_wav_path)))
    addToken(base)
  }

  const callIdRegex = new RegExp(`(?:\\bcallId=${callId}\\b|\\bcall\\s+${callId}\\b|\\[callId=${callId}\\])`, 'i')

  const [services, perUnitLogs] = await Promise.all([
    fetchServicesStatuses(),
    Promise.all(
      MONITORED_SERVICES.map(async (srv) => {
        try {
          const { stdout } = await execFileAsync(
            'journalctl',
            ['-u', srv.unit, '--since', sinceStr, '--until', untilStr, '--no-pager', '--output=json'],
            { maxBuffer: 32 * 1024 * 1024, timeout: 8_000 },
          )
          return String(stdout || '')
            .split('\n')
            .filter(Boolean)
            .map((line) => parseJournalJsonLine(line, srv.unit))
            .filter(Boolean)
        } catch (err) {
          log.warn(`Error tracing journalctl for ${srv.unit}:`, err.message)
          return []
        }
      }),
    ),
  ])

  const allEntries = coalesceParsedLogEntries(/** @type {any[]} */ (perUnitLogs.flat()))
  const initialTokenList = Array.from(tokens)

  const matchesDirectTokens = (/** @type {string} */ msg) => {
    if (callIdRegex.test(msg)) return true
    for (const tok of initialTokenList) {
      if (msg.includes(tok)) return true
    }
    return false
  }

  // Pass 1: discover correlated UUIDs, SIP Call-IDs (`id@host`), and worker AI step entries
  /** @type {Set<string>} */
  const discoveredIds = new Set()
  /** @type {Array<{ unit: string, timestampMs: number, message: string }>} */
  const matchedWorkerEntries = []

  for (const entry of allEntries) {
    if (!entry) continue
    if (!matchesDirectTokens(entry.message)) continue

    if (entry.unit === 'siprec-worker.service') {
      matchedWorkerEntries.push(entry)
    }
    harvestIdentifiers(entry.message, discoveredIds)
  }

  // Pass 1.5: harvest secondary channel UUIDs from matched Drachtio/FreeSWITCH packets
  for (const entry of allEntries) {
    if (!entry) continue
    if (entry.unit !== 'drachtio.service' && entry.unit !== 'freeswitch.service') continue
    const lowerMsg = entry.message.toLowerCase()
    const hitsDiscovered = Array.from(discoveredIds).some((id) => lowerMsg.includes(id))
    if (hitsDiscovered) {
      harvestIdentifiers(entry.message, discoveredIds)
    }
  }

  const whisperWindows = extractStepWindows(matchedWorkerEntries, /\[4\/5\].*Whisper/i)
  const llamaWindows = extractStepWindows(matchedWorkerEntries, /\[5\/5\].*LLM/i)

  const inWindows = (/** @type {number} */ ts, /** @type {Array<{ startMs: number, endMs: number }>} */ windows) =>
    windows.some((w) => ts >= w.startMs && w.endMs >= ts)

  // Pass 2: collect all matching entries across SIP, media, worker, and AI inference servers
  const correlatedList = Array.from(discoveredIds)
  const serviceMap = new Map(services.map((s) => [s.unit, s]))
  const matched = []
  let seq = 0

  for (const entry of allEntries) {
    if (!entry) continue
    const lowerMsg = entry.message.toLowerCase()
    const isCorrelatedMatch = correlatedList.some((id) => lowerMsg.includes(id))
    const isWhisperWindowMatch = entry.unit === 'whisper-server.service' && inWindows(entry.timestampMs, whisperWindows)
    const isLlamaWindowMatch = entry.unit === 'llama-server.service' && inWindows(entry.timestampMs, llamaWindows)

    if (!matchesDirectTokens(entry.message) && !isCorrelatedMatch && !isWhisperWindowMatch && !isLlamaWindowMatch) continue

    seq += 1
    const srv = serviceMap.get(entry.unit)
    const usec = entry.timestampUsec || entry.timestampMs * 1000
    matched.push({
      id: `trace-${callId}-${seq}`,
      unit: entry.unit,
      level: entry.level,
      serviceLabel: srv?.label || entry.unit.replace('.service', ''),
      serviceState: srv?.state || 'unknown',
      message: entry.message,
      count: 1,
      firstSeenUsec: usec,
      lastSeenUsec: usec,
      firstSeenMs: entry.timestampMs,
      lastSeenMs: entry.timestampMs,
      firstSeenIso: entry.timestampIso,
      lastSeenIso: entry.timestampIso,
      isAcknowledged: false,
      isServiceDown: srv ? srv.state !== 'active' : false,
      resolved: entry.level !== 'ERROR',
    })
  }

  return {
    call: {
      id: call.id,
      callType: call.call_type,
      callerDn: call.caller_dn,
      calleeDn: call.callee_dn,
      status: call.status,
      startedAt: call.started_at,
      endedAt: call.ended_at,
      siprecSessionId: call.siprec_session_id,
    },
    services,
    items: matched,
  }
}
