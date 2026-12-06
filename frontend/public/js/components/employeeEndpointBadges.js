// frontend/public/js/components/employeeEndpointBadges.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 presentational badge list component (`EmployeeEndpointBadges`, `#tpl-employee-endpoint-badges`)
 * rendering an employee's synchronized CUCM SIP devices, directory numbers, and recording status indicators.
 */

import { defineComponent } from 'vue'

/** Employee CUCM endpoint badges component bound to `#tpl-employee-endpoint-badges`. */
export const employeeEndpointBadges = defineComponent({
  name: 'EmployeeEndpointBadges',
  template: '#tpl-employee-endpoint-badges',
  props: {
    endpoints: {
      type: Array,
      default: () => [],
    },
  },
})
