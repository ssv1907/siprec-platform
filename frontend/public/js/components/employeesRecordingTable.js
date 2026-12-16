// frontend/public/js/components/employeesRecordingTable.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 table wrapper component (`EmployeesRecordingTable`, `#tpl-employees-recording-table`)
 * rendering the employee call-recording & controller assignment management table with bulk line selection,
 * sortable headers, pagination controls, and `employees-recording-row` items.
 */

import { defineComponent } from 'vue'
import { employeesRecordingRow } from './employeesRecordingRow.js'

/** Employee CUCM recording & assignment status table component bound to `#tpl-employees-recording-table`. */
export const employeesRecordingTable = defineComponent({
  name: 'EmployeesRecordingTable',
  template: '#tpl-employees-recording-table',
  components: {
    'employees-recording-row': employeesRecordingRow,
  },
  props: {
    employees: { type: Array, required: true },
    total: { type: Number, required: true },
    limit: { type: Number, required: true },
    offset: { type: Number, required: true },
    loading: { type: Boolean, default: false },
    selectedEndpointIds: { type: Array, required: true },
    isAllSelected: { type: Boolean, default: false },
    canSelect: { type: Boolean, default: false },
    assignProcessing: { type: Boolean, default: false },
    sortIndicator: { type: Function, required: true },
  },
  emits: ['toggle-select-all', 'toggle-select-employee', 'toggle-select-endpoint', 'unassign-endpoint', 'sort', 'prev-page', 'next-page', 'go-to-page'],
})
