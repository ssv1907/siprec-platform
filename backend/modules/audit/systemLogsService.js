// backend/modules/audit/systemLogsService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Aggregates systemd unit health (`systemctl is-active`) and the last 24 hours of
 * raw chronological `journalctl` output across all core platform services without event deduplication.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { logAudit } from '../../core/audit.js'
import { createLogger } from '../../core/logger.js'
import { selectPlatformSetting, upsertPlatformSetting } from '../settings/platformSettingsQueries.js'
import { parseJournalJsonLine } from './journalParser.js'
import { coalesceParsedLogEntries } from './journalParser.js'

export { parseJournalJsonLine }

const execFileAsync = promisify(execFile)
const log = createLogger('SYS-LOGS')
const ACK_SETTING_KEY = 'system_logs_ack'
const CACHE_TTL_MS = 4_000
const LINES_PER_SERVICE = 400

/** Systemd units monitored on the host alongside their UI display labels. */
export const MONITORED_SERVICES = Object.freeze([
  { unit: 'siprec-api.service', label: 'REST API' },
  { unit: 'siprec-worker.service', label: 'AI Worker' },
  { unit: 'siprec-ingest.service', label: 'SIPREC Ingest' },
  { unit: 'siprec-frontend.service', label: 'Web UI' },
  { unit: 'whisper-server.service', label: 'Whisper ASR' },
  { unit: 'llama-server.service', label: 'LLM Server' },
  { unit: 'drachtio.service', label: 'Drachtio SIP' },
  { unit: 'freeswitch.service', label: 'FreeSWITCH' },
])

/** @type {any} */
let cachedSnapshot = null
let cachedAtMs = 0

/** Invalidates the in-memory 24-hour snapshot cache when live events arrive. */
export function invalidateSystemLogsCache() {
  cachedSnapshot = null
  cachedAtMs = 0
}

async function getAcknowledgedTimestamp() {
  try {
    const raw = await selectPlatformSetting(ACK_SETTING_KEY)
    const ts = raw?.acknowledgedAt ? Date.parse(raw.acknowledgedAt) : 0
    return Number.isFinite(ts) ? ts : 0
  } catch {
    return 0
  }
}

/** Queries `systemctl is-active` across all `MONITORED_SERVICES` (handles non-zero exit when any unit is inactive). */
export async function fetchServicesStatuses() {
  const units = MONITORED_SERVICES.map((s) => s.unit)
  try {
    const { stdout } = await execFileAsync('systemctl', ['is-active', ...units], { timeout: 3_000 })
    const lines = String(stdout || '')
      .trim()
      .split('\n')
    return MONITORED_SERVICES.map((srv, idx) => ({ unit: srv.unit, label: srv.label, state: (lines.at(idx) || 'unknown').trim() }))
  } catch (err) {
    // `systemctl is-active` exits with code 3 when at least one unit is not active, still writing states to stdout
    const lines = String(err?.stdout || '')
      .trim()
      .split('\n')
    return MONITORED_SERVICES.map((srv, idx) => ({ unit: srv.unit, label: srv.label, state: (lines.at(idx) || 'unknown').trim() }))
  }
}

/** Reads the most recent `journalctl` entries for a single systemd unit in ascending chronological order. */
async function fetchUnitJournalLines(unit) {
  try {
    const { stdout } = await execFileAsync('journalctl', ['-u', unit, '--since', '24 hours ago', '-n', String(LINES_PER_SERVICE), '--reverse', '--no-pager', '--output=json'], { maxBuffer: 6 * 1024 * 1024, timeout: 5_000 })
    return String(stdout || '')
      .split('\n')
      .filter(Boolean)
      .reverse()
      .map((line) => ({ unit, line }))
  } catch (err) {
    log.warn(`Error reading journalctl for ${unit}:`, err.message)
    return []
  }
}

/**
 * Collects service statuses and raw 24-hour journal log entries per unit, using a 4-second
 * in-memory cache unless `forceRefresh` is requested.
 */
export async function collectSystemErrorLogs(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh)
  const now = Date.now()
  if (!forceRefresh && cachedSnapshot && CACHE_TTL_MS > now - cachedAtMs) return cachedSnapshot

  const [services, ackTs, perUnitBatches] = await Promise.all([fetchServicesStatuses(), getAcknowledgedTimestamp(), Promise.all(MONITORED_SERVICES.map((s) => fetchUnitJournalLines(s.unit)))])
  const serviceMap = new Map(services.map((s) => [s.unit, s]))
  const rawRecords = perUnitBatches.flat()

  const rawParsed = rawRecords.map(({ unit: fallbackUnit, line }) => parseJournalJsonLine(line, fallbackUnit)).filter(Boolean)
  const coalescedEntries = coalesceParsedLogEntries(/** @type {any[]} */ (rawParsed))

  /** @type {any[]} */
  const parsedItems = []
  let seq = 0

  for (const parsed of coalescedEntries) {
    seq += 1
    const srv = serviceMap.get(parsed.unit)
    const isError = parsed.level === 'ERROR'
    const isAcknowledged = isError && ackTs > 0 && parsed.timestampMs <= ackTs
    const isServiceDown = (srv?.state || 'unknown') !== 'active'
    const isRecent = now - parsed.timestampMs <= 5 * 60 * 1000

    parsedItems.push({
      id: `log-${parsed.unit}-${parsed.timestampUsec}-${seq}`,
      unit: parsed.unit,
      level: parsed.level,
      serviceLabel: srv?.label || parsed.unit.replace('.service', ''),
      serviceState: srv?.state || 'unknown',
      message: parsed.message,
      count: 1,
      firstSeenUsec: parsed.timestampUsec,
      lastSeenUsec: parsed.timestampUsec,
      firstSeenMs: parsed.timestampMs,
      lastSeenMs: parsed.timestampMs,
      firstSeenIso: parsed.timestampIso,
      lastSeenIso: parsed.timestampIso,
      isAcknowledged,
      isServiceDown,
      resolved: !isError || isAcknowledged || (!isServiceDown && !isRecent),
    })
  }

  const items = parsedItems.sort((a, b) => b.lastSeenUsec - a.lastSeenUsec || b.lastSeenMs - a.lastSeenMs)
  const unackErrors = items.filter((item) => item.level === 'ERROR' && !item.isAcknowledged)

  cachedSnapshot = {
    generatedAt: new Date(now).toISOString(),
    acknowledgedAt: ackTs > 0 ? new Date(ackTs).toISOString() : null,
    summary: {
      unacknowledgedEvents: unackErrors.length,
      activeGroups: unackErrors.length,
      totalGroups24h: items.length,
      downServicesCount: services.filter((s) => s.state !== 'active').length,
    },
    services,
    items,
  }
  cachedAtMs = now
  return cachedSnapshot
}

/**
 * Persists the current UTC timestamp as the error acknowledgment watermark, logs an audit event,
 * invalidates the cache, and returns a refreshed system log snapshot.
 */
export async function acknowledgeAllSystemErrors(actorUser = null) {
  const nowIso = new Date().toISOString()
  await upsertPlatformSetting(ACK_SETTING_KEY, { acknowledgedAt: nowIso }, actorUser?.id ?? null)
  await logAudit({ userId: actorUser?.id || null, username: actorUser?.username || 'system', action: 'system_logs.acknowledged', targetType: 'platform_settings', targetId: ACK_SETTING_KEY, details: { acknowledgedAt: nowIso } })
  invalidateSystemLogsCache()
  return collectSystemErrorLogs({ forceRefresh: true })
}
