// backend/modules/biometrics/voiceprintMergeService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Service layer for detecting near-duplicate employee voiceprints
 * and executing audited, transactional profile merges.
 */

import { logAudit } from '../../core/audit.js'
import { withTransaction } from '../../core/db.js'
import { l2Normalize } from '../../integrations/sherpa-engine.js'
import { executeEmployeeMergeInTx, selectVoiceprintDuplicates } from './voiceprintMergeQueries.js'

/**
 * Creates an `Error` annotated with an HTTP `statusCode` for Express error-handling middleware.
 *
 * @param {number} statusCode
 * @param {string} message
 * @returns {Error & { statusCode?: number }}
 */
function createServiceError(statusCode, message) {
  /** @type {Error & { statusCode?: number }} */
  const err = new Error(message)
  err.statusCode = statusCode
  return err
}

/**
 * Queries pairs of active enrolled employees whose voiceprint similarity is `>= 0.90`.
 *
 * @returns {Promise<Awaited<ReturnType<typeof selectVoiceprintDuplicates>>>}
 */
export async function findVoiceprintDuplicates() {
  return selectVoiceprintDuplicates(0.9)
}

/**
 * Merges a duplicate employee profile (`sourceEmployeeId`) into a primary profile (`targetEmployeeId`)
 * inside a database transaction, re-normalizing the combined voiceprint and writing an audit log entry.
 *
 * @param {Object} params
 * @param {string|number} params.sourceEmployeeId - Duplicate employee ID to absorb and deactivate.
 * @param {string|number} params.targetEmployeeId - Primary employee ID to retain.
 * @param {{ id: string|number, username?: string, email?: string|null }} params.actor - Admin performing the merge.
 * @param {string|undefined} [params.ipAddress] - Client IP address for audit logging.
 * @param {string|null|undefined} [params.userAgent] - Client HTTP User-Agent string.
 * @returns {Promise<{
 *   targetEmployeeId: string|number,
 *   targetFullName: string,
 *   participantsMoved: number,
 *   affectedCalls: number
 * }>}
 */
export async function mergeEmployeeProfiles({ sourceEmployeeId, targetEmployeeId, actor, ipAddress, userAgent }) {
  if (sourceEmployeeId === targetEmployeeId) {
    throw createServiceError(400, 'Please specify two different employee profiles to merge.')
  }

  return withTransaction(async (client) => {
    const merged = await executeEmployeeMergeInTx(client, {
      sourceEmployeeId,
      targetEmployeeId,
      normalizeFn: l2Normalize,
    })

    if (!merged) {
      throw createServiceError(404, 'One of the selected employee profiles was not found.')
    }

    await logAudit(
      {
        userId: actor.id,
        userEmail: actor.email || actor.username,
        action: 'employees.merged',
        targetType: 'employee',
        targetId: targetEmployeeId,
        ipAddress,
        userAgent,
        details: {
          sourceEmployeeId,
          sourceFullName: merged.source.full_name,
          sourceCucmUserId: merged.source.cucm_userid,
          targetEmployeeId,
          targetFullName: merged.target.full_name,
          targetCucmUserId: merged.target.cucm_userid,
          participantsMoved: merged.participantsMovedCount,
          affectedCalls: merged.affectedCallsCount,
        },
      },
      client,
    )

    return {
      targetEmployeeId,
      targetFullName: merged.target.full_name,
      participantsMoved: merged.participantsMovedCount,
      affectedCalls: merged.affectedCallsCount,
    }
  })
}
