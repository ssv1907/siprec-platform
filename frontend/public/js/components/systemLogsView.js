// frontend/public/js/components/systemLogsView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 system diagnostics & journald log viewer (`SystemLogsView`, `#tpl-system-logs-view`).
 * Polls `/api/system/error-logs` every 5 seconds, tracks per-unit service health and severity counts,
 * filters deduplicated log groups by systemd unit, severity level, and text search, and lets admins
 * acknowledge active alerts via `POST /api/system/error-logs/acknowledge`.
 */

import { computed, defineComponent, onMounted, onUnmounted, ref } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'
import { formatDateTime } from '../utils/formatters.js'

/** System error logs & service health view component bound to `#tpl-system-logs-view`. */
export const systemLogsView = defineComponent({
  name: 'SystemLogsView',
  template: '#tpl-system-logs-view',
  setup() {
    const loading = ref(false)
    const acknowledging = ref(false)
    const livePolling = ref(true)
    const errorMessage = ref('')
    const successMessage = ref('')

    /** @type {{ value: any[] }} */
    const services = ref([])
    /** @type {{ value: any[] }} */
    const items = ref([])
    /** @type {{ value: string|null }} */
    const acknowledgedAt = ref(null)
    const summary = ref({ unacknowledgedEvents: 0, activeGroups: 0, totalGroups24h: 0, downServicesCount: 0 })

    const selectedUnit = ref('')
    const levelFilter = ref('ALL')
    const searchQuery = ref('')
    const showResolved = ref(true)

    /** @type {ReturnType<typeof setInterval>|null} */
    let pollTimer = null

    /** Fetches systemd unit statuses and grouped log entries from `/api/system/error-logs`. */
    async function loadLogs(forceRefresh = false) {
      loading.value = true
      try {
        const query = forceRefresh ? '?refresh=1' : ''
        const data = await apiRequest(`/api/system/error-logs${query}`)
        services.value = Array.isArray(data.services) ? data.services : []
        items.value = Array.isArray(data.items) ? data.items : []
        acknowledgedAt.value = data.acknowledgedAt || null
        if (data.summary) summary.value = data.summary
        errorMessage.value = ''
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      } finally {
        loading.value = false
      }
    }

    /** Marks all current error log groups as acknowledged and resets the unacknowledged counter. */
    async function acknowledgeErrors() {
      acknowledging.value = true
      errorMessage.value = ''
      successMessage.value = ''
      try {
        const data = await apiRequest('/api/system/error-logs/acknowledge', { method: 'POST' })
        services.value = Array.isArray(data.services) ? data.services : []
        items.value = Array.isArray(data.items) ? data.items : []
        acknowledgedAt.value = data.acknowledgedAt || null
        if (data.summary) summary.value = data.summary
        successMessage.value = t('All current errors marked as resolved. Counter reset.')
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        acknowledging.value = false
      }
    }

    function toggleServiceFilter(/** @type {string} */ unit) {
      selectedUnit.value = selectedUnit.value === unit ? '' : unit
    }

    const levelCounts = computed(() => {
      const counts = { ALL: 0, WARN_ERROR: 0, ERROR: 0, WARN: 0, INFO: 0 }
      for (const item of items.value) {
        if (selectedUnit.value && item.unit !== selectedUnit.value) continue
        if (!showResolved.value && item.isAcknowledged) continue
        const lvl = item.level || 'INFO'
        counts.ALL += 1
        if (lvl === 'ERROR') {
          counts.ERROR += 1
          counts.WARN_ERROR += 1
        } else if (lvl === 'WARN') {
          counts.WARN += 1
          counts.WARN_ERROR += 1
        } else {
          counts.INFO += 1
        }
      }
      return counts
    })

    const filteredItems = computed(() => {
      const q = searchQuery.value.toLowerCase()
      return items.value.filter((item) => {
        if (!showResolved.value && item.isAcknowledged) return false
        if (selectedUnit.value && item.unit !== selectedUnit.value) return false
        const lvl = item.level || 'INFO'
        if (levelFilter.value === 'WARN_ERROR' && lvl !== 'WARN' && lvl !== 'ERROR') return false
        if (levelFilter.value === 'ERROR' && lvl !== 'ERROR') return false
        if (levelFilter.value === 'WARN' && lvl !== 'WARN') return false
        if (levelFilter.value === 'INFO' && lvl !== 'INFO' && lvl !== 'DEBUG') return false
        if (q && !item.message.toLowerCase().includes(q) && !(item.serviceLabel || '').toLowerCase().includes(q)) return false
        return true
      })
    })

    function formatTime(/** @type {string} */ iso) {
      return formatDateTime(iso)
    }

    onMounted(() => {
      loadLogs(true)
      pollTimer = setInterval(() => {
        if (livePolling.value && !loading.value) loadLogs(false)
      }, 5000)
    })

    onUnmounted(() => {
      if (pollTimer) clearInterval(pollTimer)
    })

    return {
      loading,
      acknowledging,
      livePolling,
      errorMessage,
      successMessage,
      services,
      items,
      acknowledgedAt,
      summary,
      selectedUnit,
      levelFilter,
      levelCounts,
      searchQuery,
      showResolved,
      filteredItems,
      loadLogs,
      acknowledgeErrors,
      toggleServiceFilter,
      formatTime,
    }
  },
})
