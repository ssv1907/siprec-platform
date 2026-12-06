// frontend/public/js/components/employeesTable.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 table component (`EmployeesTable`, `#tpl-employees-table`)
 * displaying corporate employees, their voiceprint enrollment progress, sortable columns,
 * bulk selection checkboxes, and nested `employee-endpoint-badges`.
 */

import { defineComponent } from 'vue'
import { employeeEndpointBadges } from './employeeEndpointBadges.js'

/** Employees & biometrics directory table component bound to `#tpl-employees-table`. */
export const employeesTable = defineComponent({
  name: 'EmployeesTable',
  template: '#tpl-employees-table',
  components: {
    'employee-endpoint-badges': employeeEndpointBadges,
  },
  props: {
    employees: {
      type: Array,
      default: () => [],
    },
    total: {
      type: Number,
      default: 0,
    },
    limit: {
      type: Number,
      default: 30,
    },
    offset: {
      type: Number,
      default: 0,
    },
    loading: {
      type: Boolean,
      default: false,
    },
    selectedIds: {
      type: Array,
      default: () => [],
    },
    isAllSelected: {
      type: Boolean,
      default: false,
    },
    isAdmin: {
      type: Boolean,
      default: false,
    },
    sortIndicator: {
      type: Function,
      required: true,
    },
    formatStatus: {
      type: Function,
      required: true,
    },
  },
  emits: ['toggle-select-all', 'toggle-select', 'sort', 'prev-page', 'next-page'],
})
