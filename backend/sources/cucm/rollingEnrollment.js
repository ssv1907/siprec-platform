// backend/sources/cucm/rollingEnrollment.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Nightly CUCM 15 Rolling Enrollment rotation orchestrator (runs at 23:00).
 * Disables temporary call recording on endpoints of newly enrolled employees,
 * processes queued manual enrollment requests, and backfills open auto-enrollment slots.
 */

import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { isBiometricsEnabled } from '../../modules/settings/settingsService.js'
import { restoreCucmRecordingForEmployee } from './enrollmentRollback.js'
import { fillAutoRollingEnrollmentSlots, popManualEnrollmentNightlyQueue, startEmployeeRollingEnrollment } from './rollingEnrollmentService.js'

const log = createLogger('CUCM-ROTATION')

/**
 * @typedef {Object} NightlyRotationResult
 * @property {number} disabledCnt
 * @property {number} failedCnt
 * @property {number} manualStarted
 * @property {number} autoStarted
 */

/**
 * Executes the nightly 23:00 CUCM recording rotation batch:
 * 1. Aborts immediately if voice biometrics are disabled in AI runtime settings.
 * 2. Restores (`recFlag = 0`) overridden endpoints for employees who reached `'enrolled'` status.
 * 3. Drains the deferred manual enrollment queue (`popManualEnrollmentNightlyQueue`).
 * 4. Fills remaining concurrent auto-enrollment slots via `fillAutoRollingEnrollmentSlots`.
 *
 * @returns {Promise<NightlyRotationResult>}
 */
export async function runNightlyCucmRotation() {
  const biometricsActive = await isBiometricsEnabled()
  if (!biometricsActive) {
    log.info('Nightly CUCM Rolling Enrollment rotation skipped: voice biometrics disabled in settings.')
    return { disabledCnt: 0, failedCnt: 0, manualStarted: 0, autoStarted: 0 }
  }

  log.info('Starting nightly CUCM Rolling Enrollment rotation (23:00)...')

  // Find enrolled employees whose lines still have temporary platform recording enabled
  const { rows: completedEmployees } = await query(`
    SELECT DISTINCT e.id, e.full_name
    FROM employees e
    JOIN employee_endpoints ep ON ep.employee_id = e.id
    WHERE e.enrollment_status = 'enrolled'
      AND ep.is_rec_overridden = TRUE
  `)

  let disabledCnt = 0
  let failedCnt = 0
  for (const emp of completedEmployees) {
    log.info(`Disabling CUCM recording for completed employee "${emp.full_name}" (ID=${emp.id})...`)
    try {
      await restoreCucmRecordingForEmployee(emp.id)
      disabledCnt += 1
    } catch (err) {
      failedCnt += 1
      log.warn(`Nightly rotation: Failed to disable recording for employeeId=${emp.id} (retry tomorrow): ${err.message || err}`)
    }
  }

  // Process manual enrollment requests deferred to the 23:00 CUCM maintenance window
  const manualQueue = await popManualEnrollmentNightlyQueue()
  let manualStarted = 0
  for (const item of manualQueue) {
    try {
      await startEmployeeRollingEnrollment({
        employeeId: item.employeeId,
        recordingProfileUuid: item.recordingProfileUuid,
        recordingMediaSource: item.recordingMediaSource,
        isAuto: false,
        applyImmediately: true,
      })
      manualStarted += 1
    } catch (err) {
      log.warn(`Nightly rotation: Skipping manual request employeeId=${item.employeeId}: ${err.message}`)
    }
  }

  const autoStarted = await fillAutoRollingEnrollmentSlots()
  log.info(`Nightly rotation completed: disabled=${disabledCnt}, errors=${failedCnt}, manual started=${manualStarted}, auto slots started=${autoStarted}`)
  return { disabledCnt, failedCnt, manualStarted, autoStarted }
}
