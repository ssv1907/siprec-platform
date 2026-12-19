// frontend/public/js/components/systemLogsStream.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Composable managing real-time SSE streaming (`/api/system/error-logs/stream`),
 * 24-hour snapshot loading, alert acknowledgement, and per-call trace queries for `SystemLogsView`.
 */

import { ref } from 'vue'
import { apiRequest, getStoredToken } from '../api/client.js'
import { t } from '../i18n/index.js'

const MAX_LIVE_ITEMS = 3500

/**
 * Provides reactive state and network/SSE handlers for the system diagnostics log workspace.
 *
 * @param {() => void} [onResetPagination] - Optional callback triggered when switching log modes.
 */
export function useSystemLogsStream(onResetPagination) {
  const loading = ref(false)
  const acknowledging = ref(false)
  const streamConnected = ref(false)
  const errorMessage = ref('')
  const successMessage = ref('')

  /** @type {{ value: any[] }} */
  const services = ref([])
  /** @type {{ value: any[] }} */
  const items = ref([])
  /** @type {{ value: string|null }} */
  const acknowledgedAt = ref(null)
  const summary = ref({ unacknowledgedEvents: 0, activeGroups: 0, totalGroups24h: 0, downServicesCount: 0 })

  const callIdInput = ref('')
  /** @type {{ value: any|null }} */
  const tracedCall = ref(null)

  /** @type {EventSource|null} */
  let eventSource = null
  /** @type {ReturnType<typeof setTimeout>|null} */
  let reconnectTimer = null

  /** Loads initial 24-hour systemd unit statuses and log entries from `/api/system/error-logs`. */
  async function loadLogs(forceRefresh = false) {
    if (tracedCall.value) return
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

  function stopLogStream() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (eventSource) {
      eventSource.close()
      eventSource = null
    }
    streamConnected.value = false
  }

  /** Opens a real-time SSE connection receiving instant `journalctl -f` log entries. */
  function startLogStream() {
    stopLogStream()
    const token = getStoredToken()
    if (!token) return

    const streamUrl = `/api/system/error-logs/stream?token=${encodeURIComponent(token)}`
    const es = new EventSource(streamUrl)

    es.onopen = () => {
      streamConnected.value = true
    }

    es.addEventListener('connected', () => {
      streamConnected.value = true
    })

    es.addEventListener('log_entry', (/** @type {MessageEvent} */ event) => {
      if (tracedCall.value) return
      try {
        const entry = JSON.parse(event.data)
        if (!entry || !entry.id) return
        const next = [entry, ...items.value]
        if (next.length > MAX_LIVE_ITEMS) next.length = MAX_LIVE_ITEMS
        items.value = next
        if (entry.level === 'ERROR' && !entry.isAcknowledged) {
          summary.value = {
            ...summary.value,
            unacknowledgedEvents: (summary.value.unacknowledgedEvents || 0) + 1,
            activeGroups: (summary.value.activeGroups || 0) + 1,
            totalGroups24h: next.length,
          }
        }
      } catch {
        // Ignore malformed SSE payload
      }
    })

    es.addEventListener('services_status', (/** @type {MessageEvent} */ event) => {
      try {
        const payload = JSON.parse(event.data)
        if (Array.isArray(payload?.services)) {
          services.value = payload.services
        }
      } catch {
        // Ignore malformed SSE payload
      }
    })

    es.onerror = () => {
      streamConnected.value = false
      es.close()
      if (eventSource === es) eventSource = null
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          startLogStream()
        }, 2500)
      }
    }

    eventSource = es
  }

  /** Loads full chronological journald trace for a specific numeric call ID. */
  async function traceCall() {
    const rawId = String(callIdInput.value || '')
      .trim()
      .replace(/^#/, '')
    if (!rawId) {
      clearCallTrace()
      return
    }
    const numericId = Number(rawId)
    if (!Number.isInteger(numericId) || numericId <= 0) {
      errorMessage.value = t('Invalid call ID')
      return
    }

    loading.value = true
    errorMessage.value = ''
    successMessage.value = ''
    try {
      const data = await apiRequest(`/api/system/error-logs/call/${numericId}`)
      tracedCall.value = data.call || { id: numericId }
      services.value = Array.isArray(data.services) ? data.services : services.value
      items.value = Array.isArray(data.items) ? data.items : []
      onResetPagination?.()
    } catch (/** @type {any} */ err) {
      errorMessage.value = err.message || t('Failed to load data')
    } finally {
      loading.value = false
    }
  }

  /** Exits per-call trace mode and returns to the live 24-hour system log stream. */
  function clearCallTrace() {
    callIdInput.value = ''
    tracedCall.value = null
    errorMessage.value = ''
    successMessage.value = ''
    onResetPagination?.()
    loadLogs(true)
  }

  /** Marks all current error logs as acknowledged and resets the unacknowledged counter. */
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

  return {
    loading,
    acknowledging,
    streamConnected,
    errorMessage,
    successMessage,
    services,
    items,
    acknowledgedAt,
    summary,
    callIdInput,
    tracedCall,
    loadLogs,
    startLogStream,
    stopLogStream,
    traceCall,
    clearCallTrace,
    acknowledgeErrors,
  }
}
