// frontend/public/js/components/auditLogsBox.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 presentational table component (`AuditLogsBox`, `#tpl-audit-logs-box`)
 * displaying paginated immutable audit log entries with search filtering and timestamp formatting.
 */

import { defineComponent } from 'vue'
import { formatDateTime } from '../utils/formatters.js'

/** Audit log table component bound to `#tpl-audit-logs-box`. */
export const auditLogsBox = defineComponent({
  name: 'AuditLogsBox',
  template: '#tpl-audit-logs-box',
  props: {
    logs: {
      type: Array,
      default: () => [],
    },
    total: {
      type: Number,
      default: 0,
    },
    limit: {
      type: Number,
      default: 50,
    },
    offset: {
      type: Number,
      default: 0,
    },
    search: {
      type: String,
      default: '',
    },
    loading: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['update:search', 'prev-page', 'next-page'],
  setup() {
    /** Formats an ISO-8601 audit timestamp into the localized UI date/time format. */
    function formatTime(/** @type {string} */ isoStr) {
      return formatDateTime(isoStr)
    }

    return {
      formatTime,
    }
  },
})
