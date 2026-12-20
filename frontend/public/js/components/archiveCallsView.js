// frontend/public/js/components/archiveCallsView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 archive calls view component (`ArchiveCallsView`, `#tpl-archive-calls-view`).
 * Manages paginated call history with debounced full-text/metadata search, call-type and status
 * filters, multi-column sorting, throttled SSE state refresh updates, and the `call-details-modal` drawer.
 */

import { defineComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { apiRequest, getStoredToken } from '../api/client.js'
import { t } from '../i18n/index.js'
import { useDynamicPageLimit } from '../utils/formatters.js'
import { archiveCallRow } from './archiveCallRow.js'
import { callDetailsModal } from './callDetailsModal.js'

/** Archive calls dashboard view component bound to `#tpl-archive-calls-view`. */
export const archiveCallsView = defineComponent({
  name: 'ArchiveCallsView',
  template: '#tpl-archive-calls-view',
  components: {
    'archive-call-row': archiveCallRow,
    'call-details-modal': callDetailsModal,
  },
  setup() {
    /** @type {{ value: any[] }} */
    const items = ref([])
    const total = ref(0)
    const offset = ref(0)
    const limit = useDynamicPageLimit({
      reservedPx: 315,
      rowHeightPx: 74,
      onLimitChange: () => {
        offset.value = 0
        loadArchiveCalls()
      },
    })
    const searchQuery = ref('')
    const callTypeFilter = ref('')
    const statusFilter = ref('')
    const sortBy = ref('startedAt')
    const sortDir = ref('desc')
    const loading = ref(false)
    const errorMessage = ref('')
    const streamConnected = ref(false)
    const nowMs = ref(Date.now())
    /** @type {{ value: number|null }} */
    const selectedCallId = ref(null)

    /** @type {ReturnType<typeof setInterval>|null} */
    let clockTimer = null
    /** @type {ReturnType<typeof setTimeout>|null} */
    let searchDebounceTimer = null
    /** @type {ReturnType<typeof setTimeout>|null} */
    let sseRefreshTimer = null
    /** @type {EventSource|null} */
    let eventSource = null

    /** Queries `POST /api/calls/search` (`scope: 'archive'`) with active search, filter, sort, and pagination parameters. */
    async function loadArchiveCalls() {
      loading.value = true
      errorMessage.value = ''
      try {
        /** @type {Record<string, any>} */
        const payload = {
          scope: 'archive',
          sortBy: sortBy.value,
          sortDir: sortDir.value,
          limit: limit.value,
          offset: offset.value,
        }
        if (searchQuery.value) {
          payload.q = searchQuery.value
        }
        if (callTypeFilter.value) {
          payload.callType = callTypeFilter.value
        }
        if (statusFilter.value) {
          payload.status = statusFilter.value
        }

        const data = await apiRequest('/api/calls/search', {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        items.value = Array.isArray(data.items) ? data.items : []
        total.value = Number(data.total || 0)
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      } finally {
        loading.value = false
      }
    }

    /** Coalesces bursts of `call_state_changed` SSE events into a single archive reload every 250ms. */
    function scheduleSseRefresh() {
      if (sseRefreshTimer) return
      sseRefreshTimer = setTimeout(() => {
        sseRefreshTimer = null
        loadArchiveCalls()
      }, 250)
    }

    /** Opens an authenticated SSE stream (`/api/calls/stream`) to update processing stage indicators live. */
    function connectEventStream() {
      const token = getStoredToken()
      if (!token) return

      if (eventSource) {
        eventSource.close()
        eventSource = null
      }

      const streamUrl = `/api/calls/stream?token=${encodeURIComponent(token)}`
      eventSource = new EventSource(streamUrl)

      eventSource.addEventListener('connected', () => {
        streamConnected.value = true
      })

      eventSource.addEventListener('call_state_changed', () => {
        scheduleSseRefresh()
      })

      eventSource.onerror = () => {
        streamConnected.value = false
      }
    }

    function toggleSort(/** @type {string} */ columnKey) {
      if (sortBy.value === columnKey) {
        sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
      } else {
        sortBy.value = columnKey
        sortDir.value = columnKey === 'startedAt' ? 'desc' : 'asc'
      }
      offset.value = 0
      loadArchiveCalls()
    }

    function sortIndicator(/** @type {string} */ columnKey) {
      if (sortBy.value !== columnKey) return ''
      return sortDir.value === 'asc' ? '↑' : '↓'
    }
    watch(searchQuery, () => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer)
      }
      searchDebounceTimer = setTimeout(() => {
        offset.value = 0
        loadArchiveCalls()
      }, 300)
    })

    watch([callTypeFilter, statusFilter], () => {
      offset.value = 0
      loadArchiveCalls()
    })

    function prevPage() {
      if (offset.value === 0) return
      offset.value = Math.max(0, offset.value - limit.value)
      loadArchiveCalls()
    }

    function nextPage() {
      if (offset.value + limit.value >= total.value) return
      offset.value += limit.value
      loadArchiveCalls()
    }

    function goToPage(/** @type {number|string} */ page) {
      offset.value = Math.max(0, (Number(page) - 1) * limit.value)
      loadArchiveCalls()
    }

    function openCallDetails(/** @type {number|string} */ callId) {
      selectedCallId.value = Number(callId)
    }

    function closeCallDetails() {
      selectedCallId.value = null
    }

    onMounted(() => {
      loadArchiveCalls()
      connectEventStream()
      clockTimer = setInterval(() => {
        nowMs.value = Date.now()
      }, 1000)
    })

    onUnmounted(() => {
      if (clockTimer) {
        clearInterval(clockTimer)
        clockTimer = null
      }
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer)
        searchDebounceTimer = null
      }
      if (sseRefreshTimer) {
        clearTimeout(sseRefreshTimer)
        sseRefreshTimer = null
      }
      if (eventSource) {
        eventSource.close()
        eventSource = null
      }
    })

    return {
      items,
      total,
      limit,
      offset,
      searchQuery,
      callTypeFilter,
      statusFilter,
      sortBy,
      sortDir,
      loading,
      errorMessage,
      streamConnected,
      nowMs,
      selectedCallId,
      loadArchiveCalls,
      toggleSort,
      sortIndicator,
      prevPage,
      nextPage,
      goToPage,
      openCallDetails,
      closeCallDetails,
    }
  },
})
