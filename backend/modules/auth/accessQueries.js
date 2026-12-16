// backend/modules/auth/accessQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Row-level access control (ACL) SQL clause builders for the `controller` role.
 * Restricts `controller` users to calls and employees matching their assigned `controller_targets`
 * (by specific `employee_id`, `department`, or CUCM `endpoint_id`), while leaving `admin` and `supervisor` unfiltered.
 */

/**
 * Appends a SQL `EXISTS` predicate restricting call visibility when `user.role === 'controller'`.
 * Mutates `params` by pushing `user.id` and returns the parameterized SQL fragment, or `null` if no filter applies.
 *
 * @param {{ id: string|number, role: string }|null|undefined} user - Authenticated request user.
 * @param {any[]} params - Mutable SQL bind parameter array (`$1`, `$2`, ...).
 * @param {string} [callAlias='c'] - Table alias for `calls` in the outer query.
 * @returns {string|null} SQL `WHERE` predicate string, or `null` when unrestricted.
 */
export function appendCallAccessCondition(user, params, callAlias = 'c') {
  if (!user || user.role !== 'controller') {
    return null
  }

  params.push(user.id)
  const userIdx = params.length

  return `
    EXISTS (
      SELECT 1
      FROM call_participants cp_acl
      LEFT JOIN employees emp_acl ON emp_acl.id = cp_acl.employee_id
      JOIN controller_targets ct ON ct.user_id = $${userIdx}
      LEFT JOIN employee_endpoints ep_acl ON ep_acl.id = ct.endpoint_id
      WHERE cp_acl.call_id = ${callAlias}.id
        AND (
          (ct.employee_id IS NOT NULL AND cp_acl.employee_id = ct.employee_id)
          OR (ct.department IS NOT NULL AND emp_acl.department = ct.department)
          OR (
            ct.endpoint_id IS NOT NULL
            AND (
              (cp_acl.device_name IS NOT NULL AND cp_acl.device_name = ep_acl.device_name)
              OR (cp_acl.employee_id = ep_acl.employee_id AND (${callAlias}.caller_dn = ep_acl.dn OR ${callAlias}.callee_dn = ep_acl.dn))
            )
          )
        )
    )
  `
}

/**
 * Appends a SQL `EXISTS` predicate restricting employee visibility when `user.role === 'controller'`.
 * Mutates `params` by pushing `user.id` and returns the parameterized SQL fragment, or `null` if no filter applies.
 *
 * @param {{ id: string|number, role: string }|null|undefined} user - Authenticated request user.
 * @param {any[]} params - Mutable SQL bind parameter array (`$1`, `$2`, ...).
 * @param {string} [empAlias='e'] - Table alias for `employees` in the outer query.
 * @returns {string|null} SQL `WHERE` predicate string, or `null` when unrestricted.
 */
export function appendEmployeeAccessCondition(user, params, empAlias = 'e') {
  if (!user || user.role !== 'controller') {
    return null
  }

  params.push(user.id)
  const userIdx = params.length

  return `
    EXISTS (
      SELECT 1
      FROM controller_targets ct
      LEFT JOIN employee_endpoints ep_acl ON ep_acl.id = ct.endpoint_id
      WHERE ct.user_id = $${userIdx}
        AND (
          (ct.employee_id IS NOT NULL AND ${empAlias}.id = ct.employee_id)
          OR (ct.department IS NOT NULL AND ${empAlias}.department = ct.department)
          OR (ct.endpoint_id IS NOT NULL AND ep_acl.employee_id = ${empAlias}.id)
        )
    )
  `
}
