// frontend/public/js/components/auditLogsView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 container view component (`AuditLogsView`, `#tpl-audit-logs-view`)
 * for inspecting the immutable system audit log with debounced search and dynamic pagination.
 */

import { defineComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'
import { useDynamicPageLimit } from '../utils/formatters.js'
import { auditLogsBox } from './auditLogsBox.js'

/** Audit log page view component bound to `#tpl-audit-logs-view`. */
export const auditLogsView = defineComponent({
  name: 'AuditLogsView',
  template: '#tpl-audit-logs-view',
  components: { 'audit-logs-box': auditLogsBox },
  setup() {
    const errorMessage = ref('')
    /** @type {{ value: any[] }} */
    const auditLogs = ref([])
    const auditTotal = ref(0)
    const auditOffset = ref(0)
    const auditLimit = useDynamicPageLimit({
      reservedPx: 300,
      rowHeightPx: 44,
      onLimitChange: () => {
        auditOffset.value = 0
        loadAuditLogs()
      },
    })
    const auditSearch = ref('')
    const auditLoading = ref(false)
    /** @type {ReturnType<typeof setTimeout>|null} */
    let auditSearchTimer = null

    /** Fetches paginated audit entries from `/api/audit-logs`. */
    async function loadAuditLogs() {
      auditLoading.value = true
      try {
        const params = new URLSearchParams({
          limit: String(auditLimit.value),
          offset: String(auditOffset.value),
        })
        if (auditSearch.value) params.set('search', auditSearch.value)
        const data = await apiRequest(`/api/audit-logs?${params.toString()}`)
        auditLogs.value = Array.isArray(data.logs) ? data.logs : []
        auditTotal.value = Number(data.total || 0)
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      } finally {
        auditLoading.value = false
      }
    }

    watch(auditSearch, () => {
      if (auditSearchTimer) clearTimeout(auditSearchTimer)
      auditSearchTimer = setTimeout(() => {
        auditOffset.value = 0
        loadAuditLogs()
      }, 300)
    })

    function prevAuditPage() {
      if (auditOffset.value === 0) return
      auditOffset.value = Math.max(0, auditOffset.value - auditLimit.value)
      loadAuditLogs()
    }

    function nextAuditPage() {
      if (auditOffset.value + auditLimit.value >= auditTotal.value) return
      auditOffset.value += auditLimit.value
      loadAuditLogs()
    }

    function goToAuditPage(/** @type {number|string} */ page) {
      auditOffset.value = Math.max(0, (Number(page) - 1) * auditLimit.value)
      loadAuditLogs()
    }

    onMounted(() => loadAuditLogs())
    onUnmounted(() => {
      if (auditSearchTimer) clearTimeout(auditSearchTimer)
    })

    return {
      errorMessage,
      auditLogs,
      auditTotal,
      auditLimit,
      auditOffset,
      auditSearch,
      auditLoading,
      prevAuditPage,
      nextAuditPage,
      goToAuditPage,
    }
  },
})
