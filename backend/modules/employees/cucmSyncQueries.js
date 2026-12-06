// backend/modules/employees/cucmSyncQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Transactional PostgreSQL upsert and reconciliation queries for CUCM directory synchronization.
 * Syncs `employees` and `employee_endpoints`, preserves original CUCM recording snapshots when
 * platform overrides (`is_rec_overridden`) are active, and deactivates departed CUCM users.
 */

/**
 * Inserts or updates a CUCM employee record inside a transaction and marks them active.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {Object} employee
 * @param {string} employee.cucmUserId - Unique CUCM `userid`.
 * @param {string} employee.fullName - Employee display name.
 * @param {string|null} [employee.department] - Department name from CUCM.
 * @param {string|null} [employee.email] - Email address from CUCM (retains existing value if null).
 * @returns {Promise<number>} Primary key `id` of the upserted `employees` row.
 */
export async function upsertSyncedEmployeeInTx(client, { cucmUserId, fullName, department, email }) {
  const empRes = await client.query(
    `
    INSERT INTO employees (
      cucm_userid,
      full_name,
      department,
      email,
      is_active,
      deactivated_at
    )
    VALUES ($1, $2, $3, $4, TRUE, NULL)
    ON CONFLICT (cucm_userid) DO UPDATE SET
      full_name      = EXCLUDED.full_name,
      department     = EXCLUDED.department,
      email          = COALESCE(EXCLUDED.email, employees.email),
      is_active      = TRUE,
      deactivated_at = NULL
    RETURNING id
    `,
    [cucmUserId, fullName, department, email],
  )
  return empRes.rows.at(0).id
}

/**
 * Upserts a phone/softphone line appearance (`device_name`, `dn`) for `employeeId`.
 * Preserves `original_rec_*` baseline columns if `is_rec_overridden` is currently `TRUE`
 * so the platform can later restore the pre-enrollment CUCM recording state.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {Object} params
 * @param {number} params.employeeId - Owning employee ID.
 * @param {{
 *   deviceName: string,
 *   dn: string,
 *   lineIndex: number,
 *   recFlag: number,
 *   recProfileUuid: string|null,
 *   recProfileName: string|null,
 *   recMediaSource: number
 * }} params.ep - Normalized endpoint snapshot from CUCM AXL.
 * @returns {Promise<void>}
 */
export async function upsertSyncedEndpointInTx(client, { employeeId, ep }) {
  await client.query(
    `
    INSERT INTO employee_endpoints (
      employee_id,
      device_name,
      dn,
      line_index,
      rec_flag,
      rec_profile_uuid,
      rec_profile_name,
      rec_media_source,
      original_rec_flag,
      original_rec_profile_uuid,
      original_rec_media_source,
      is_active,
      last_synced_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $5, $6, $8, TRUE, NOW())
    ON CONFLICT (device_name, dn) DO UPDATE SET
      employee_id               = EXCLUDED.employee_id,
      line_index                = EXCLUDED.line_index,
      rec_flag                  = EXCLUDED.rec_flag,
      rec_profile_uuid          = EXCLUDED.rec_profile_uuid,
      rec_profile_name          = EXCLUDED.rec_profile_name,
      rec_media_source          = EXCLUDED.rec_media_source,
      original_rec_flag         = CASE
        WHEN employee_endpoints.is_rec_overridden THEN employee_endpoints.original_rec_flag
        ELSE EXCLUDED.original_rec_flag
      END,
      original_rec_profile_uuid = CASE
        WHEN employee_endpoints.is_rec_overridden THEN employee_endpoints.original_rec_profile_uuid
        ELSE EXCLUDED.original_rec_profile_uuid
      END,
      original_rec_media_source = CASE
        WHEN employee_endpoints.is_rec_overridden THEN employee_endpoints.original_rec_media_source
        ELSE EXCLUDED.original_rec_media_source
      END,
      is_active                 = TRUE,
      last_synced_at            = NOW()
    `,
    [employeeId, ep.deviceName, ep.dn, ep.lineIndex, ep.recFlag, ep.recProfileUuid, ep.recProfileName, ep.recMediaSource],
  )
}

/**
 * Deletes stale `employee_endpoints` rows for `employeeId` that are no longer present in CUCM.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {number} employeeId - Employee ID.
 * @param {string[]} activeEndpointKeys - Composite keys formatted as `'${deviceName}::${dn}'`.
 * @returns {Promise<number>} Number of deleted endpoint rows.
 */
export async function deleteRemovedEmployeeEndpointsInTx(client, employeeId, activeEndpointKeys) {
  if (activeEndpointKeys.length > 0) {
    const res = await client.query(
      `
      DELETE FROM employee_endpoints
      WHERE employee_id = $1
        AND (device_name || '::' || dn) <> ALL($2::text[])
      `,
      [employeeId, activeEndpointKeys],
    )
    return res.rowCount ?? 0
  }

  const res = await client.query(
    `
    DELETE FROM employee_endpoints
    WHERE employee_id = $1
    `,
    [employeeId],
  )
  return res.rowCount ?? 0
}

/**
 * Soft-deactivates active employees absent from `activeCucmUserIds` and deletes their endpoints.
 *
 * @param {import('pg').PoolClient} client - Active transactional PostgreSQL client.
 * @param {string[]} activeCucmUserIds - Full list of active `cucm_userid` values from the latest CUCM sync.
 * @returns {Promise<{ employeesDeactivated: number, endpointsDeleted: number }>}
 */
export async function deactivateMissingEmployeesAndPurgeEndpointsInTx(client, activeCucmUserIds) {
  const deactRes = await client.query(
    `
    UPDATE employees
    SET is_active      = FALSE,
        deactivated_at = COALESCE(deactivated_at, NOW())
    WHERE is_active = TRUE
      AND cucm_userid <> ALL($1::text[])
    RETURNING id
    `,
    [activeCucmUserIds],
  )

  const deactivatedIds = deactRes.rows.map((r) => Number(r.id))
  let endpointsDeleted = 0

  if (deactivatedIds.length > 0) {
    const delEpRes = await client.query(
      `
      DELETE FROM employee_endpoints
      WHERE employee_id = ANY($1::bigint[])
      `,
      [deactivatedIds],
    )
    endpointsDeleted = delEpRes.rowCount ?? 0
  }

  return {
    employeesDeactivated: deactivatedIds.length,
    endpointsDeleted,
  }
}
