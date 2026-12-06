// backend/sources/cucm/rollingEnrollmentSettings.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Configuration, deferred nightly manual queue, and auto-slot backfill helpers
 * for CUCM 15 Rolling Enrollment (`rolling_enrollment_auto` and `rolling_enrollment_manual_queue`
 * entries in `platform_settings`).
 */

import { logAudit } from '../../core/audit.js'
import { createLogger } from '../../core/logger.js'
import { countCurrentlyEnrollingEmployees, selectAutoEnrollCandidates, selectPlatformSetting, upsertPlatformSetting } from '../../modules/settings/platformSettingsQueries.js'

const log = createLogger('ROLLING-ENROLL-CFG')

/** Platform setting key storing automated Rolling Enrollment scheduler configuration. */
export const AUTO_ENROLL_SETTING_KEY = 'rolling_enrollment_auto'
/** Platform setting key storing deferred manual enrollment requests for the 23:00 rotation window. */
export const MANUAL_QUEUE_SETTING_KEY = 'rolling_enrollment_manual_queue'

/** Creates an Error annotated with an HTTP `statusCode` for Express error middleware. */
function createServiceError(statusCode, message) {
  /** @type {Error & { statusCode?: number }} */
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/**
 * Normalizes CUCM preferred recording media source (`1` = Phone, `2` = Gateway), defaulting to `2`.
 *
 * @param {any} raw
 * @returns {1|2}
 */
export function normalizeMediaSource(raw) {
  const num = Number(raw)
  return num === 1 || num === 2 ? num : 2
}

/**
 * Sanitizes raw JSONB auto-enrollment settings into a canonical configuration object.
 *
 * @param {any} raw
 * @returns {{
 *   autoEnabled: boolean,
 *   recordingProfileUuid: string,
 *   recordingMediaSource: 1|2,
 *   maxConcurrent: number,
 *   targetDepartments: string[]
 * }}
 */
export function normalizeAutoSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const maxConcurrent = Math.min(50, Math.max(1, Number(src.maxConcurrent) || 3))
  const targetDepartments = Array.isArray(src.targetDepartments) ? src.targetDepartments.map((d) => String(d).trim()).filter(Boolean) : []

  return {
    autoEnabled: Boolean(src.autoEnabled),
    recordingProfileUuid: typeof src.recordingProfileUuid === 'string' ? src.recordingProfileUuid.trim() : '',
    recordingMediaSource: normalizeMediaSource(src.recordingMediaSource),
    maxConcurrent,
    targetDepartments,
  }
}

/**
 * Returns current automated Rolling Enrollment settings along with the live count of `'enrolling'` employees.
 *
 * @returns {Promise<ReturnType<typeof normalizeAutoSettings> & { activeEnrollingCount: number }>}
 */
export async function getRollingEnrollmentSettings() {
  const [rawSettings, activeEnrollingCount] = await Promise.all([selectPlatformSetting(AUTO_ENROLL_SETTING_KEY), countCurrentlyEnrollingEmployees()])

  return {
    ...normalizeAutoSettings(rawSettings),
    activeEnrollingCount,
  }
}

/**
 * Validates and persists automated Rolling Enrollment settings to `platform_settings` and writes an audit event.
 *
 * @param {Object} params
 * @param {Object} params.settings - Raw settings payload from API request.
 * @param {Object|null} [params.actor] - Authenticated admin user.
 * @param {string|null} [params.ipAddress]
 * @param {string|null} [params.userAgent]
 * @returns {Promise<ReturnType<typeof normalizeAutoSettings> & { activeEnrollingCount: number, scheduledAt: string }>}
 */
export async function saveRollingEnrollmentSettings({ settings, actor, ipAddress, userAgent }) {
  const normalized = normalizeAutoSettings(settings)

  if (normalized.autoEnabled && !normalized.recordingProfileUuid) {
    throw createServiceError(400, 'For enabling automatic mode, specify Recording Profile CUCM 15.')
  }

  await upsertPlatformSetting(AUTO_ENROLL_SETTING_KEY, normalized, actor?.id || null)

  await logAudit({
    userId: actor?.id || null,
    userEmail: actor?.email || actor?.username || null,
    action: 'rolling_enrollment.auto_settings_updated',
    targetType: 'system',
    ipAddress,
    userAgent,
    details: normalized,
  })

  const activeEnrollingCount = await countCurrentlyEnrollingEmployees()
  return {
    ...normalized,
    activeEnrollingCount,
    scheduledAt: '23:00',
  }
}

/**
 * Upserts a deferred manual enrollment request into `rolling_enrollment_manual_queue` for 23:00 execution.
 *
 * @param {Object} params
 * @param {string|number} params.employeeId
 * @param {string} params.recordingProfileUuid
 * @param {number} params.recordingMediaSource
 * @returns {Promise<void>}
 */
export async function enqueueManualEnrollmentForNightly({ employeeId, recordingProfileUuid, recordingMediaSource }) {
  const rawQueue = await selectPlatformSetting(MANUAL_QUEUE_SETTING_KEY)
  const items = Array.isArray(rawQueue) ? rawQueue.filter((item) => Number(item.employeeId) !== Number(employeeId)) : []
  items.push({
    employeeId: Number(employeeId),
    recordingProfileUuid: String(recordingProfileUuid || '').trim(),
    recordingMediaSource: normalizeMediaSource(recordingMediaSource),
    queuedAt: new Date().toISOString(),
  })
  await upsertPlatformSetting(MANUAL_QUEUE_SETTING_KEY, items, null)
}

/**
 * Atomically reads and clears all queued manual enrollment items during the 23:00 nightly rotation.
 *
 * @returns {Promise<Array<{ employeeId: number, recordingProfileUuid: string, recordingMediaSource: 1|2, queuedAt: string }>>}
 */
export async function popManualEnrollmentNightlyQueue() {
  const rawQueue = await selectPlatformSetting(MANUAL_QUEUE_SETTING_KEY)
  const items = Array.isArray(rawQueue) ? rawQueue : []
  if (items.length > 0) {
    await upsertPlatformSetting(MANUAL_QUEUE_SETTING_KEY, [], null)
  }
  return items
}

/**
 * Computes open concurrency slots (`maxConcurrent - currentEnrolling`), queries eligible `'pending'`
 * employees, and invokes `startFn` for each candidate.
 *
 * @param {(opts: { employeeId: number, recordingProfileUuid: string, recordingMediaSource: 1|2, isAuto: boolean, applyImmediately: boolean }) => Promise<any>} startFn
 * @returns {Promise<number>} Number of employees newly started in auto-enrollment.
 */
export async function fillAutoRollingEnrollmentSlotsWithStarter(startFn) {
  const rawSettings = await selectPlatformSetting(AUTO_ENROLL_SETTING_KEY)
  const settings = normalizeAutoSettings(rawSettings)

  if (!settings.autoEnabled || !settings.recordingProfileUuid) {
    return 0
  }

  const currentEnrolling = await countCurrentlyEnrollingEmployees()
  const freeSlots = settings.maxConcurrent - currentEnrolling
  if (freeSlots <= 0) {
    return 0
  }

  const candidates = await selectAutoEnrollCandidates({
    targetDepartments: settings.targetDepartments,
    recordingProfileUuid: settings.recordingProfileUuid,
    limit: freeSlots,
  })

  let started = 0
  for (const candidate of candidates) {
    try {
      await startFn({
        employeeId: candidate.id,
        recordingProfileUuid: settings.recordingProfileUuid,
        recordingMediaSource: settings.recordingMediaSource,
        isAuto: true,
        applyImmediately: true,
      })
      started += 1
      log.info(`Auto Rolling Enrollment: started training for "${candidate.full_name}" (ID=${candidate.id})`)
    } catch (err) {
      log.warn(`Auto Rolling Enrollment: skipping employeeId=${candidate.id}: ${err.message}`)
    }
  }

  return started
}
