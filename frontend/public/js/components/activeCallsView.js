// frontend/public/js/components/activeCallsView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 view component (`ActiveCallsView`, `#tpl-active-calls-view`) for live calls.
 * Fetches active/queued/processing calls with debounced search, call-type filtering,
 * dynamic viewport-based pagination, a 1-second live duration ticker, and real-time
 * Server-Sent Events (`EventSource`) refresh updates.
 */

import { defineComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { apiRequest, getStoredToken } from '../api/client.js'
import { t } from '../i18n/index.js'
import { useDynamicPageLimit } from '../utils/formatters.js'
import { activeCallRow } from './activeCallRow.js'

/** Active calls dashboard view component bound to `#tpl-active-calls-view`. */
export const activeCallsView = defineComponent({
  name: 'ActiveCallsView',
  template: '#tpl-active-calls-view',
  components: {
    'active-call-row': activeCallRow,
  },
  setup() {
    /** @type {{ value: any[] }} */
    const items = ref([])
    const total = ref(0)
    const offset = ref(0)
    const limit = useDynamicPageLimit({
      reservedPx: 340,
      rowHeightPx: 46,
      onLimitChange: () => {
        offset.value = 0
        loadActiveCalls()
      },
    })
    const searchQuery = ref('')
    const callTypeFilter = ref('')
    const loading = ref(false)
    const errorMessage = ref('')
    const streamConnected = ref(false)
    const nowMs = ref(Date.now())

    /** @type {ReturnType<typeof setInterval>|null} */
    let clockTimer = null
    /** @type {ReturnType<typeof setTimeout>|null} */
    let searchDebounceTimer = null
    /** @type {EventSource|null} */
    let eventSource = null

    /** Queries `POST /api/calls/search` (`scope: 'active'`) with current search, filter, and pagination state. */
    async function loadActiveCalls() {
      loading.value = true
      errorMessage.value = ''
      try {
        /** @type {Record<string, any>} */
        const payload = {
          scope: 'active',
          sortBy: 'startedAt',
          sortDir: 'desc',
          limit: limit.value,
          offset: offset.value,
        }
        if (searchQuery.value) {
          payload.q = searchQuery.value
        }
        if (callTypeFilter.value) {
          payload.callType = callTypeFilter.value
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

    /** Opens an authenticated SSE stream (`/api/calls/stream`) to trigger live table refreshes. */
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
        loadActiveCalls()
      })

      eventSource.onerror = () => {
        streamConnected.value = false
      }
    }

    watch(searchQuery, () => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer)
      }
      searchDebounceTimer = setTimeout(() => {
        offset.value = 0
        loadActiveCalls()
      }, 300)
    })

    watch(callTypeFilter, () => {
      offset.value = 0
      loadActiveCalls()
    })

    function prevPage() {
      if (offset.value === 0) return
      offset.value = Math.max(0, offset.value - limit.value)
      loadActiveCalls()
    }

    function nextPage() {
      if (offset.value + limit.value >= total.value) return
      offset.value += limit.value
      loadActiveCalls()
    }

    function goToPage(/** @type {number|string} */ page) {
      offset.value = Math.max(0, (Number(page) - 1) * limit.value)
      loadActiveCalls()
    }

    onMounted(() => {
      loadActiveCalls()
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
      loading,
      errorMessage,
      streamConnected,
      nowMs,
      loadActiveCalls,
      prevPage,
      nextPage,
      goToPage,
    }
  },
})

