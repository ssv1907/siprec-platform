// backend/sources/cucm/rollingEnrollmentService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview CUCM 15 Rolling Enrollment and line recording management service.
 * Coordinates immediate or nightly-deferred CUCM AXL recording activation (`recFlag = 1`),
 * protects lines already bound to third-party recording profiles, rolls back overridden endpoints
 * on cancellation, and toggles permanent line recording (`setEmployeeEndpointsRecording`).
 */

import { logAudit } from '../../core/audit.js'
import { query } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { fetchRecordingProfiles, updateLineRecording } from '../../integrations/cucm-axl.js'
import { deleteDraftVoiceprintByEmployeeId } from '../../modules/biometrics/voiceprintsQueries.js'
import { markEmployeeEnrolling, recordEndpointSyncError, restoreEmployeeEnrollmentStatus, saveEndpointRecordingState, selectActiveEmployeeEndpoints, selectEmployeeById, selectOverriddenEmployeeEndpoints } from '../../modules/employees/employeeEnrollmentQueries.js'
import { enqueueManualEnrollmentForNightly, fillAutoRollingEnrollmentSlotsWithStarter, getRollingEnrollmentSettings, normalizeMediaSource, popManualEnrollmentNightlyQueue, saveRollingEnrollmentSettings } from './rollingEnrollmentSettings.js'

const log = createLogger('ROLLING-ENROLL-SVC')

export { getRollingEnrollmentSettings, popManualEnrollmentNightlyQueue, saveRollingEnrollmentSettings }

/**
 * @typedef {Object} FailedEndpointDetail
 * @property {number|string} endpointId
 * @property {string} deviceName
 * @property {string} dn
 * @property {string} error
 */

/** Creates an Error annotated with an HTTP `statusCode` for Express error middleware. */
function createServiceError(statusCode, message) {
  /** @type {Error & { statusCode?: number }} */
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

function cleanUuid(val) {
  return String(val || '')
    .trim()
    .replace(/^\{|\}$/g, '')
    .toLowerCase()
}

/** Returns `true` if `ep` is actively recorded (`rec_flag` 1 or 2) under a different CUCM recording profile. */
function hasActiveRecordingOnOtherProfile(ep, targetProfileUuid) {
  const flag = Number(ep.rec_flag || 0)
  if (flag !== 1 && flag !== 2) return false
  const currentProf = cleanUuid(ep.rec_profile_uuid)
  const targetProf = cleanUuid(targetProfileUuid)
  return Boolean(currentProf && targetProf && currentProf !== targetProf)
}

/** Returns `true` if `ep` already has active recording enabled on `targetProfileUuid`. */
function hasActiveRecordingOnOurProfile(ep, targetProfileUuid) {
  const flag = Number(ep.rec_flag || 0)
  if (flag !== 1 && flag !== 2) return false
  const currentProf = cleanUuid(ep.rec_profile_uuid)
  const targetProf = cleanUuid(targetProfileUuid)
  return Boolean(currentProf && targetProf && currentProf === targetProf)
}

/** Looks up the human-readable CUCM recording profile name for `profileUuid` via AXL. */
async function resolveRecordingProfileName(profileUuid) {
  if (!profileUuid) return null
  try {
    const profiles = await fetchRecordingProfiles()
    const target = cleanUuid(profileUuid)
    const found = profiles.find((p) => cleanUuid(p.uuid) === target)
    return found?.name || null
  } catch {
    return null
  }
}

/**
 * Starts Rolling Enrollment for an active employee by either deferring the request to the
 * 23:00 nightly maintenance queue (`applyImmediately = false`) or immediately enabling
 * CUCM call recording (`recFlag = 1`) via AXL on all active employee lines.
 *
 * @param {Object} params
 * @param {string|number} params.employeeId - Target employee ID.
 * @param {string} params.recordingProfileUuid - Target CUCM recording profile UUID.
 * @param {number} [params.recordingMediaSource=2] - CUCM preferred media source (`1` = Phone, `2` = Gateway).
 * @param {boolean} [params.shadowMode=true] - Keep CUCM identity visible until voiceprint completes.
 * @param {Object|null} [params.actor=null] - Authenticated admin user triggering the action.
 * @param {string|null} [params.ipAddress=null] - Client IP address for audit logging.
 * @param {string|null} [params.userAgent=null] - Client User-Agent for audit logging.
 * @param {boolean} [params.isAuto=false] - Whether initiated by the automated background scheduler.
 * @param {boolean} [params.applyImmediately=true] - Apply AXL changes now vs queuing for 23:00 rotation.
 * @returns {Promise<{
 *   endpointsUpdated: number,
 *   alreadyRecordedOurProfileCount?: number,
 *   queuedForNightly?: boolean,
 *   scheduledAt?: string,
 *   failedEndpoints: FailedEndpointDetail[]
 * }>}
 */
export async function startEmployeeRollingEnrollment({ employeeId, recordingProfileUuid, recordingMediaSource = 2, shadowMode = true, actor = null, ipAddress = null, userAgent = null, isAuto = false, applyImmediately = true }) {
  const employee = await selectEmployeeById(employeeId)
  if (!employee) {
    throw createServiceError(404, 'Employee not found.')
  }
  if (!employee.is_active) {
    throw createServiceError(400, 'It is impossible to start Rolling Enrollment for an inactive employee.')
  }
  if (employee.enrollment_status === 'enrolling') {
    throw createServiceError(409, `Fingerprint collection for employee "${employee.full_name}" is already running.`)
  }

  const endpoints = await selectActiveEmployeeEndpoints(employeeId)
  if (endpoints.length === 0) {
    throw createServiceError(400, 'The employee has no active devices/lines in CUCM.')
  }

  // Refuse to touch any employee whose line is already recorded under a third-party/compliance profile
  const blockedEp = endpoints.find((ep) => hasActiveRecordingOnOtherProfile(ep, recordingProfileUuid))
  if (blockedEp) {
    throw createServiceError(409, `Device ${blockedEp.device_name} (${blockedEp.dn}) is already recorded under another profile — changing any employee's devices is prohibited.`)
  }

  if (!applyImmediately && !isAuto) {
    await query(`UPDATE employees SET enrollment_status = 'pending', is_shadow_enroll = $2 WHERE id = $1`, [employeeId, Boolean(shadowMode)])
    await enqueueManualEnrollmentForNightly({ employeeId, recordingProfileUuid, recordingMediaSource })

    await logAudit({
      userId: actor?.id || null,
      userEmail: actor?.email || actor?.username || null,
      action: 'rolling_enrollment.queued_for_nightly',
      targetType: 'employee',
      targetId: employeeId,
      ipAddress,
      userAgent,
      details: { recordingProfileUuid, recordingMediaSource: normalizeMediaSource(recordingMediaSource), shadowMode: Boolean(shadowMode), scheduledAt: '23:00' },
    })

    return { endpointsUpdated: 0, queuedForNightly: true, scheduledAt: '23:00', failedEndpoints: [] }
  }

  const mediaSource = normalizeMediaSource(recordingMediaSource)
  const profileName = await resolveRecordingProfileName(recordingProfileUuid)

  let updatedCount = 0
  let alreadyRecordedOurProfileCount = 0
  /** @type {FailedEndpointDetail[]} */
  const failedEndpoints = []

  for (const ep of endpoints) {
    if (hasActiveRecordingOnOurProfile(ep, recordingProfileUuid)) {
      alreadyRecordedOurProfileCount += 1
      continue
    }

    try {
      await updateLineRecording({
        deviceName: ep.device_name,
        dn: ep.dn,
        lineIndex: ep.line_index,
        recFlag: 1,
        recProfileUuid: recordingProfileUuid,
        recMediaSource: mediaSource,
      })

      await saveEndpointRecordingState(ep.id, {
        isOverridden: true,
        recFlag: 1,
        recProfileUuid: recordingProfileUuid,
        recProfileName: profileName,
        recMediaSource: mediaSource,
      })
      updatedCount += 1
    } catch (err) {
      const reason = err.message || 'Unknown CUCM AXL error'
      log.warn(`Failure to enable recording for ${ep.device_name} (${ep.dn}): ${reason}`)
      await recordEndpointSyncError(ep.id, reason)
      failedEndpoints.push({
        endpointId: ep.id,
        deviceName: ep.device_name,
        dn: ep.dn,
        error: reason,
      })
    }
  }

  if (updatedCount === 0 && alreadyRecordedOurProfileCount === 0 && failedEndpoints.length > 0) {
    const firstError = failedEndpoints.at(0)
    throw createServiceError(502, `CUCM rejected the change on all lines (${firstError?.deviceName} / ${firstError?.dn}): ${firstError?.error}`)
  }

  await markEmployeeEnrolling(employeeId, { shadowMode: Boolean(shadowMode) })

  await logAudit({
    userId: actor?.id || null,
    userEmail: actor?.email || actor?.username || null,
    action: isAuto ? 'rolling_enrollment.auto_started' : 'rolling_enrollment.started',
    targetType: 'employee',
    targetId: employeeId,
    ipAddress,
    userAgent,
    details: {
      recordingProfileUuid,
      recordingMediaSource: mediaSource,
      shadowMode: Boolean(shadowMode),
      endpointsUpdated: updatedCount,
      alreadyRecordedOurProfileCount,
      failedCount: failedEndpoints.length,
      isAuto,
    },
  })

  return { endpointsUpdated: updatedCount, alreadyRecordedOurProfileCount, failedEndpoints }
}

/**
 * Fills available automated Rolling Enrollment concurrency slots using `startEmployeeRollingEnrollment`.
 *
 * @returns {Promise<number>} Count of employees newly enrolled into the auto-collection batch.
 */
export async function fillAutoRollingEnrollmentSlots() {
  return fillAutoRollingEnrollmentSlotsWithStarter(startEmployeeRollingEnrollment)
}
/**
 * Cancels an employee's active Rolling Enrollment, deletes any incomplete draft voiceprint,
 * disables CUCM recording (`recFlag = 0`) on platform-overridden lines, and restores status.
 *
 * @param {Object} params
 * @param {string|number} params.employeeId - Target employee ID.
 * @param {Object|null} [params.actor=null] - Authenticated admin user.
 * @param {string|null} [params.ipAddress=null]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<{ endpointsRestored: number, failedEndpoints: FailedEndpointDetail[] }>}
 */
export async function stopEmployeeRollingEnrollment({ employeeId, actor = null, ipAddress = null, userAgent = null }) {
  const employee = await selectEmployeeById(employeeId)
  if (!employee) {
    throw createServiceError(404, 'Employee not found.')
  }

  if (employee.enrollment_status === 'enrolling') {
    await deleteDraftVoiceprintByEmployeeId(employeeId)
  }

  const overriddenEndpoints = await selectOverriddenEmployeeEndpoints(employeeId)

  let restoredCount = 0
  /** @type {FailedEndpointDetail[]} */
  const failedEndpoints = []

  for (const ep of overriddenEndpoints) {
    const keepProfileUuid = ep.rec_profile_uuid || ep.original_rec_profile_uuid || null
    const keepProfileName = ep.rec_profile_name || null
    const keepMediaSource = normalizeMediaSource(ep.rec_media_source || ep.original_rec_media_source || 2)

    try {
      await updateLineRecording({
        deviceName: ep.device_name,
        dn: ep.dn,
        lineIndex: ep.line_index,
        recFlag: 0,
        recProfileUuid: keepProfileUuid,
        recMediaSource: keepMediaSource,
      })

      await saveEndpointRecordingState(ep.id, {
        isOverridden: false,
        recFlag: 0,
        recProfileUuid: keepProfileUuid,
        recProfileName: keepProfileName,
        recMediaSource: keepMediaSource,
      })
      restoredCount += 1
    } catch (err) {
      const reason = err.message || 'Unknown CUCM AXL error'
      log.warn(`Failure to disable recording for ${ep.device_name} (${ep.dn}): ${reason}`)
      await recordEndpointSyncError(ep.id, reason)
      failedEndpoints.push({
        endpointId: ep.id,
        deviceName: ep.device_name,
        dn: ep.dn,
        error: reason,
      })
    }
  }

  await restoreEmployeeEnrollmentStatus(employeeId)

  await logAudit({
    userId: actor?.id || null,
    userEmail: actor?.email || actor?.username || null,
    action: 'rolling_enrollment.stopped',
    targetType: 'employee',
    targetId: employeeId,
    ipAddress,
    userAgent,
    details: { endpointsRestored: restoredCount, failedCount: failedEndpoints.length },
  })

  return { endpointsRestored: restoredCount, failedEndpoints }
}

/**
 * Manually enables (`recFlag = 1`) or disables (`recFlag = 0`) call recording on specific
 * (or all active) CUCM endpoints of an employee without marking them as temporary overrides.
 *
 * @param {Object} params
 * @param {string|number} params.employeeId - Target employee ID.
 * @param {number[]|null} [params.endpointIds=null] - Optional subset of `employee_endpoints.id` values (`null` = all active lines).
 * @param {boolean} [params.enable=true] - `true` to enable recording, `false` to disable.
 * @param {string|null} [params.recordingProfileUuid=null] - Required CUCM recording profile UUID when `enable` is `true`.
 * @param {number} [params.recordingMediaSource=2] - CUCM preferred media source (`1` or `2`).
 * @param {Object|null} [params.actor=null] - Authenticated admin user.
 * @param {string|null} [params.ipAddress=null]
 * @param {string|null} [params.userAgent=null]
 * @returns {Promise<{ endpointsUpdated: number, failedEndpoints: FailedEndpointDetail[] }>}
 */
export async function setEmployeeEndpointsRecording({ employeeId, endpointIds = null, enable = true, recordingProfileUuid = null, recordingMediaSource = 2, actor = null, ipAddress = null, userAgent = null }) {
  const employee = await selectEmployeeById(employeeId)
  if (!employee) {
    throw createServiceError(404, 'Employee not found.')
  }
  if (!employee.is_active) {
    throw createServiceError(400, 'It is impossible to change the recording for an inactive employee.')
  }

  const allEndpoints = await selectActiveEmployeeEndpoints(employeeId)
  if (allEndpoints.length === 0) {
    throw createServiceError(400, 'The employee has no active devices/lines in CUCM.')
  }

  const requestedSet = Array.isArray(endpointIds) && endpointIds.length > 0 ? new Set(endpointIds.map((id) => Number(id))) : null

  const targetEndpoints = requestedSet ? allEndpoints.filter((ep) => requestedSet.has(Number(ep.id))) : allEndpoints

  if (targetEndpoints.length === 0) {
    throw createServiceError(400, "The selected employee's devices were not found.")
  }

  if (enable && (!recordingProfileUuid || !String(recordingProfileUuid).trim())) {
    throw createServiceError(400, 'Specify Recording Profile from CUCM 15.')
  }

  const mediaSource = normalizeMediaSource(recordingMediaSource)
  const targetRecFlag = enable ? 1 : 0
  const profileName = enable ? await resolveRecordingProfileName(recordingProfileUuid) : null

  let updatedCount = 0
  /** @type {FailedEndpointDetail[]} */
  const failedEndpoints = []

  for (const ep of targetEndpoints) {
    const effectiveProfileUuid = enable ? String(recordingProfileUuid).trim() : ep.rec_profile_uuid || ep.original_rec_profile_uuid || null
    const effectiveProfileName = enable ? profileName : ep.rec_profile_name || null
    const effectiveMediaSource = enable ? mediaSource : normalizeMediaSource(ep.rec_media_source || ep.original_rec_media_source || 2)

    try {
      await updateLineRecording({
        deviceName: ep.device_name,
        dn: ep.dn,
        lineIndex: ep.line_index,
        recFlag: targetRecFlag,
        recProfileUuid: effectiveProfileUuid,
        recMediaSource: effectiveMediaSource,
      })

      await saveEndpointRecordingState(ep.id, {
        isOverridden: false,
        recFlag: targetRecFlag,
        recProfileUuid: effectiveProfileUuid,
        recProfileName: effectiveProfileName,
        recMediaSource: effectiveMediaSource,
      })
      updatedCount += 1
    } catch (err) {
      const reason = err.message || 'Unknown CUCM AXL error'
      log.warn(`Failure to change recording for ${ep.device_name} (${ep.dn}): ${reason}`)
      await recordEndpointSyncError(ep.id, reason)
      failedEndpoints.push({
        endpointId: ep.id,
        deviceName: ep.device_name,
        dn: ep.dn,
        error: reason,
      })
    }
  }

  if (updatedCount === 0 && failedEndpoints.length > 0) {
    const firstError = failedEndpoints.at(0)
    throw createServiceError(502, `CUCM rejected the change (${firstError?.deviceName} / ${firstError?.dn}): ${firstError?.error}`)
  }

  if (employee.enrollment_status === 'enrolling') {
    await restoreEmployeeEnrollmentStatus(employeeId)
  }

  await logAudit({
    userId: actor?.id || null,
    userEmail: actor?.email || actor?.username || null,
    action: enable ? 'employee_recording.enabled' : 'employee_recording.disabled',
    targetType: 'employee',
    targetId: employeeId,
    ipAddress,
    userAgent,
    details: {
      endpointIds: targetEndpoints.map((ep) => ep.id),
      recordingProfileUuid: enable ? String(recordingProfileUuid).trim() : null,
      recordingMediaSource: mediaSource,
      endpointsUpdated: updatedCount,
      failedCount: failedEndpoints.length,
    },
  })

  return { endpointsUpdated: updatedCount, failedEndpoints }
}
