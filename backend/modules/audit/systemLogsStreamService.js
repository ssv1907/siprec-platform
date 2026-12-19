// backend/modules/audit/systemLogsStreamService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Real-time `journalctl -f` log follower and systemd status broadcaster for admin SSE clients.
 * Spawns a single shared `journalctl -f` child process while at least one admin subscriber is connected,
 * coalescing multi-line SIP/Sofia packets and stack traces before broadcasting to connected clients.
 */

import { spawn } from 'node:child_process'
import { createLivePacketCoalescer, parseJournalJsonLine } from './journalParser.js'
import { fetchServicesStatuses, invalidateSystemLogsCache, MONITORED_SERVICES } from './systemLogsService.js'

const SERVICE_LABEL_MAP = new Map(MONITORED_SERVICES.map((s) => [s.unit, s.label]))

/** @type {Set<(eventName: string, payload: any) => void>} */
const logSubscribers = new Set()
/** @type {import('node:child_process').ChildProcess|null} */
let tailProcess = null
/** @type {ReturnType<typeof setInterval>|null} */
let statusTimer = null
let streamSeq = 0

function broadcastStreamEvent(/** @type {string} */ eventName, /** @type {any} */ payload) {
  for (const listener of logSubscribers) {
    try {
      listener(eventName, payload)
    } catch {
      // Ignore closed subscriber streams
    }
  }
}

function ensureJournalFollowerRunning() {
  if (!tailProcess) {
    const unitArgs = MONITORED_SERVICES.flatMap((s) => ['-u', s.unit])
    const child = spawn('journalctl', [...unitArgs, '-f', '-n', '0', '--output=json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let lineBuf = ''

    const packetCoalescer = createLivePacketCoalescer((parsed) => {
      if (!SERVICE_LABEL_MAP.has(parsed.unit)) return
      streamSeq += 1
      invalidateSystemLogsCache()
      const usec = parsed.timestampUsec || parsed.timestampMs * 1000
      broadcastStreamEvent('log_entry', {
        id: `live-${parsed.unit}-${usec}-${streamSeq}`,
        unit: parsed.unit,
        level: parsed.level,
        serviceLabel: SERVICE_LABEL_MAP.get(parsed.unit) || parsed.unit.replace('.service', ''),
        serviceState: 'active',
        message: parsed.message,
        count: 1,
        firstSeenUsec: usec,
        lastSeenUsec: usec,
        firstSeenMs: parsed.timestampMs,
        lastSeenMs: parsed.timestampMs,
        firstSeenIso: parsed.timestampIso,
        lastSeenIso: parsed.timestampIso,
        isAcknowledged: false,
        isServiceDown: false,
        resolved: parsed.level !== 'ERROR',
      })
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (/** @type {string} */ chunk) => {
      lineBuf += chunk
      let nlIdx
      while ((nlIdx = lineBuf.indexOf('\n')) !== -1) {
        const rawLine = lineBuf.slice(0, nlIdx).trim()
        lineBuf = lineBuf.slice(nlIdx + 1)
        if (!rawLine) continue

        const parsed = parseJournalJsonLine(rawLine)
        if (!parsed || !SERVICE_LABEL_MAP.has(parsed.unit)) continue
        packetCoalescer.push(parsed)
      }
    })

    child.on('exit', () => {
      packetCoalescer.close()
      if (tailProcess === child) tailProcess = null
    })
    tailProcess = child
  }

  if (!statusTimer) {
    statusTimer = setInterval(async () => {
      if (logSubscribers.size === 0) return
      const services = await fetchServicesStatuses()
      broadcastStreamEvent('services_status', { services })
    }, 5_000)
    statusTimer.unref()
  }
}

function stopJournalFollowerIfIdle() {
  if (logSubscribers.size !== 0) return
  if (tailProcess) {
    tailProcess.kill('SIGTERM')
    tailProcess = null
  }
  if (statusTimer) {
    clearInterval(statusTimer)
    statusTimer = null
  }
}

/**
 * Subscribes an admin SSE response handler to live `journalctl -f` log entries and periodic unit statuses.
 *
 * @param {(eventName: string, payload: any) => void} listener
 * @returns {() => void} Cleanup unsubscribe callback.
 */
export function subscribeSystemLogsStream(listener) {
  logSubscribers.add(listener)
  ensureJournalFollowerRunning()
  return () => {
    logSubscribers.delete(listener)
    stopJournalFollowerIfIdle()
  }
}
