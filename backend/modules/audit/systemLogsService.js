// backend/modules/audit/systemLogsService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Aggregates systemd unit health (`systemctl is-active`) and the last 24 hours of
 * `journalctl` output across all core platform services, deduplicating repeated events by fingerprint.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { logAudit } from '../../core/audit.js'
import { createLogger } from '../../core/logger.js'
import { selectPlatformSetting, upsertPlatformSetting } from '../settings/platformSettingsQueries.js'

const execFileAsync = promisify(execFile)
const log = createLogger('SYS-LOGS')
const ACK_SETTING_KEY = 'system_logs_ack'
const CACHE_TTL_MS = 4_000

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
async function fetchServicesStatuses() {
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

function detectLogLevel(priority, rawMsg) {
  if (priority <= 3 || /\[ERROR\]|UnhandledPromiseRejection|\bError:|ECONNREFUSED|status=203\/EXEC|\bFATAL\b|\bERR\b/i.test(rawMsg)) return 'ERROR'
  if (priority === 4 || /\[WARN(?:ING)?\]|\bWARN(?:ING)?\b|DEPRECATED/i.test(rawMsg)) return 'WARN'
  if (priority >= 7 || /\[DEBUG\]|\bDEBUG\b|\bTRACE\b/i.test(rawMsg)) return 'DEBUG'
  return 'INFO'
}

/** Parses a single `--output=json` line from `journalctl` and strips redundant leading timestamps/level tags. */
function parseJournalJsonLine(line) {
  try {
    const entry = JSON.parse(line)
    const rawMsg = Array.isArray(entry.MESSAGE) ? Buffer.from(entry.MESSAGE).toString('utf8') : String(entry.MESSAGE || '')
    const unit = String(entry._SYSTEMD_UNIT || entry.UNIT || 'system').trim()
    const priority = Number(entry.PRIORITY ?? 6)
    const realtimeUsec = Number(entry.__REALTIME_TIMESTAMP || 0)
    const timestampMs = realtimeUsec > 0 ? Math.floor(realtimeUsec / 1000) : Date.now()
    const level = detectLogLevel(priority, rawMsg)
    const cleanMessage = rawMsg
      .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\s+\[(?:ERROR|WARN|WARNING|INFO|DEBUG)\]\s*/i, '')
      .replace(/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/i, '')
      .trim()
    if (!cleanMessage) return null
    return { unit, level, timestampMs, timestampIso: new Date(timestampMs).toISOString(), message: cleanMessage }
  } catch {
    return null
  }
}

/** Builds a deduplication key by masking volatile IDs, timestamps, and ephemeral port numbers. */
function normalizeLogFingerprint(unit, level, message) {
  const normalizedMsg = String(message || '')
    .replace(/\bcallId=\d+/gi, 'callId=*')
    .replace(/\bID=\d+/gi, 'ID=*')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '*')
    .replace(/:\d+\b/g, ':*')
    .slice(0, 180)
  return `${unit}::${level}::${normalizedMsg}`
}

/**
 * Collects service statuses and grouped 24-hour journal log entries, using a 4-second in-memory cache
 * unless `forceRefresh` is requested.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.forceRefresh=false] - Bypass the 4s snapshot cache.
 * @returns {Promise<{
 *   generatedAt: string,
 *   acknowledgedAt: string|null,
 *   summary: { unacknowledgedEvents: number, activeGroups: number, totalGroups24h: number, downServicesCount: number },
 *   services: Array<{ unit: string, label: string, state: string }>,
 *   items: Array<{
 *     id: string,
 *     unit: string,
 *     level: string,
 *     serviceLabel: string,
 *     serviceState: string,
 *     message: string,
 *     count: number,
 *     firstSeenMs: number,
 *     lastSeenMs: number,
 *     firstSeenIso: string,
 *     lastSeenIso: string,
 *     isAcknowledged: boolean,
 *     isServiceDown: boolean,
 *     resolved: boolean
 *   }>
 * }>}
 */
export async function collectSystemErrorLogs(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh)
  const now = Date.now()
  if (!forceRefresh && cachedSnapshot && CACHE_TTL_MS > now - cachedAtMs) return cachedSnapshot

  const [services, ackTs] = await Promise.all([fetchServicesStatuses(), getAcknowledgedTimestamp()])
  const serviceMap = new Map(services.map((s) => [s.unit, s]))
  const unitArgs = MONITORED_SERVICES.flatMap((s) => ['-u', s.unit])
  /** @type {string[]} */
  let rawLines = new Array()

  try {
    const { stdout } = await execFileAsync('journalctl', [...unitArgs, '--since', '24 hours ago', '-n', '1200', '--no-pager', '--output=json'], { maxBuffer: 12 * 1024 * 1024, timeout: 5_000 })
    rawLines = String(stdout || '')
      .split('\n')
      .filter(Boolean)
  } catch (err) {
    log.warn('Error reading journalctl:', err.message)
  }

  const grouped = new Map()
  for (const line of rawLines) {
    const parsed = parseJournalJsonLine(line)
    if (!parsed) continue
    const fp = normalizeLogFingerprint(parsed.unit, parsed.level, parsed.message)
    const existing = grouped.get(fp)
    if (!existing) {
      const srv = serviceMap.get(parsed.unit)
      grouped.set(fp, {
        id: fp,
        unit: parsed.unit,
        level: parsed.level,
        serviceLabel: srv?.label || parsed.unit.replace('.service', ''),
        serviceState: srv?.state || 'unknown',
        message: parsed.message,
        count: 1,
        firstSeenMs: parsed.timestampMs,
        lastSeenMs: parsed.timestampMs,
        firstSeenIso: parsed.timestampIso,
        lastSeenIso: parsed.timestampIso,
      })
    } else {
      existing.count += 1
      if (parsed.timestampMs < existing.firstSeenMs) {
        existing.firstSeenMs = parsed.timestampMs
        existing.firstSeenIso = parsed.timestampIso
      }
      if (parsed.timestampMs >= existing.lastSeenMs) {
        existing.lastSeenMs = parsed.timestampMs
        existing.lastSeenIso = parsed.timestampIso
        existing.message = parsed.message
      }
    }
  }

  const items = Array.from(grouped.values())
    .map((item) => {
      const isError = item.level === 'ERROR'
      const isAcknowledged = isError && ackTs > 0 && item.lastSeenMs <= ackTs
      const isServiceDown = item.serviceState !== 'active'
      const isRecent = now - item.lastSeenMs <= 5 * 60 * 1000
      return { ...item, isAcknowledged, isServiceDown, resolved: !isError || isAcknowledged || (!isServiceDown && !isRecent) }
    })
    .sort((a, b) => b.lastSeenMs - a.lastSeenMs)

  const errorItems = items.filter((item) => item.level === 'ERROR')
  cachedSnapshot = {
    generatedAt: new Date(now).toISOString(),
    acknowledgedAt: ackTs > 0 ? new Date(ackTs).toISOString() : null,
    summary: {
      unacknowledgedEvents: errorItems.reduce((acc, item) => acc + (item.isAcknowledged ? 0 : item.count), 0),
      activeGroups: errorItems.filter((item) => !item.isAcknowledged).length,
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
 *
 * @param {{ id?: string|number|null, username?: string|null }|null} [actorUser=null] - Authenticated admin user.
 * @returns {Promise<ReturnType<typeof collectSystemErrorLogs>>}
 */
export async function acknowledgeAllSystemErrors(actorUser = null) {
  const nowIso = new Date().toISOString()
  await upsertPlatformSetting(ACK_SETTING_KEY, { acknowledgedAt: nowIso }, actorUser?.id ?? null)
  await logAudit({ userId: actorUser?.id || null, username: actorUser?.username || 'system', action: 'system_logs.acknowledged', targetType: 'platform_settings', targetId: ACK_SETTING_KEY, details: { acknowledgedAt: nowIso } })
  cachedSnapshot = null
  cachedAtMs = 0
  return collectSystemErrorLogs({ forceRefresh: true })
}
