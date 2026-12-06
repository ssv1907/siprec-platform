// backend/sources/cucm/enrollmentRollback.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview CUCM AXL recording rollback helper for completed or cancelled Rolling Enrollment.
 * Disables call recording (`recFlag = 0`) on platform-overridden employee endpoints while preserving
 * the assigned recording profile UUID and preferred media source in CUCM.
 */

import { createLogger } from '../../core/logger.js'
import { updateLineRecording } from '../../integrations/cucm-axl.js'
import { recordEndpointSyncError, saveEndpointRecordingState, selectOverriddenEmployeeEndpoints } from '../../modules/employees/employeeEnrollmentQueries.js'

const log = createLogger('CUCM-ROLLBACK')

/**
 * Disables call recording (`recFlag = 0`) via CUCM AXL on all endpoints marked `is_rec_overridden = TRUE`
 * for `employeeId`, clears the override flag in PostgreSQL, and records per-endpoint AXL errors if any fail.
 *
 * @param {string|number} employeeId - Target employee ID.
 * @returns {Promise<void>}
 */
export async function restoreCucmRecordingForEmployee(employeeId) {
  const endpoints = await selectOverriddenEmployeeEndpoints(employeeId)
  if (endpoints.length === 0) return

  for (const ep of endpoints) {
    const keepProfileUuid = ep.rec_profile_uuid || ep.original_rec_profile_uuid || null
    const keepProfileName = ep.rec_profile_name || null
    const keepMediaSource = Number(ep.rec_media_source) === 1 || Number(ep.rec_media_source) === 2 ? Number(ep.rec_media_source) : 2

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

      log.info(`Recording disabled (recFlag=0, profile and media source preserved) for ${ep.device_name} (${ep.dn})`)
    } catch (err) {
      log.error(`Error disabling CUCM recording for ${ep.device_name} (${ep.dn}):`, err)
      await recordEndpointSyncError(ep.id, err.message)
    }
  }
}
