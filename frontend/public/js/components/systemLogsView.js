// frontend/public/js/components/systemLogsView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 system diagnostics & journald log viewer (`SystemLogsView`, `#tpl-system-logs-view`).
 * Composes `useSystemLogsStream` with unit/severity/text filtering, per-unit error border highlighting,
 * microsecond-accurate call-trace sorting, clipboard copy, `.log` download, and footer pagination.
 */

import { computed, defineComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { t } from '../i18n/index.js'
import { useDynamicPageLimit } from '../utils/formatters.js'
import { useSystemLogsStream } from './systemLogsStream.js'

/** System error logs & service health view component bound to `#tpl-system-logs-view`. */
export const systemLogsView = defineComponent({
  name: 'SystemLogsView',
  template: '#tpl-system-logs-view',
  setup() {
    const selectedUnit = ref('')
    const levelFilter = ref('ALL')
    const searchQuery = ref('')
    const showResolved = ref(true)
    const offset = ref(0)

    const limit = useDynamicPageLimit({
      reservedPx: 295,
      rowHeightPx: 42,
      onLimitChange: () => {
        offset.value = 0
      },
    })

    const stream = useSystemLogsStream(() => {
      levelFilter.value = 'ALL'
      offset.value = 0
    })

    function toggleServiceFilter(/** @type {string} */ unit) {
      selectedUnit.value = selectedUnit.value === unit ? '' : unit
    }

    /** Set of systemd unit names that currently have at least one unacknowledged ERROR entry. */
    const unitsWithErrors = computed(() => {
      /** @type {Set<string>} */
      const set = new Set()
      for (const item of stream.items.value) {
        if (item.level === 'ERROR' && !item.isAcknowledged) {
          set.add(item.unit)
        }
      }
      return set
    })

    const levelCounts = computed(() => {
      const counts = { ALL: 0, WARN_ERROR: 0, ERROR: 0, WARN: 0, INFO: 0 }
      for (const item of stream.items.value) {
        if (selectedUnit.value && item.unit !== selectedUnit.value) continue
        if (!stream.tracedCall.value && !showResolved.value && item.isAcknowledged) continue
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
      const isTrace = Boolean(stream.tracedCall.value)
      const list = stream.items.value.filter((item) => {
        if (!isTrace && !showResolved.value && item.isAcknowledged) return false
        if (selectedUnit.value && item.unit !== selectedUnit.value) return false
        const lvl = item.level || 'INFO'
        if (levelFilter.value === 'WARN_ERROR' && lvl !== 'WARN' && lvl !== 'ERROR') return false
        if (levelFilter.value === 'ERROR' && lvl !== 'ERROR') return false
        if (levelFilter.value === 'WARN' && lvl !== 'WARN') return false
        if (levelFilter.value === 'INFO' && lvl !== 'INFO' && lvl !== 'DEBUG') return false
        if (q && !item.message.toLowerCase().includes(q) && !(item.serviceLabel || '').toLowerCase().includes(q)) return false
        return true
      })

      if (isTrace) {
        return [...list].sort((a, b) => (a.lastSeenUsec || (a.lastSeenMs || 0) * 1000) - (b.lastSeenUsec || (b.lastSeenMs || 0) * 1000))
      }
      return list
    })

    const paginatedItems = computed(() => {
      return filteredItems.value.slice(offset.value, offset.value + limit.value)
    })

    watch([selectedUnit, levelFilter, searchQuery, showResolved], () => {
      offset.value = 0
    })

    function prevPage() {
      offset.value = Math.max(0, offset.value - limit.value)
    }

    function nextPage() {
      if (offset.value + limit.value >= filteredItems.value.length) return
      offset.value += limit.value
    }

    function goToPage(/** @type {number} */ page) {
      offset.value = Math.max(0, (Number(page) - 1) * limit.value)
    }

    /** Formats currently visible log/trace entries as a plain-text `.log` document. */
    function buildTraceLogContent() {
      const lines = []
      const call = stream.tracedCall.value
      if (call) {
        const headerParts = [
          `Call #${call.id}`,
          call.callerDn || call.calleeDn ? `${call.callerDn || '-'} -> ${call.calleeDn || '-'}` : '',
          call.callType ? `type=${call.callType}` : '',
          call.status ? `status=${call.status}` : '',
          call.startedAt ? `started=${call.startedAt}` : '',
          call.siprecSessionId ? `session=${call.siprecSessionId}` : '',
        ].filter(Boolean)
        lines.push(`=== ${headerParts.join(' | ')} ===`, '')
      }
      for (const item of filteredItems.value) {
        lines.push(`[${formatTime(item.lastSeenIso)}] [${item.level}] [${item.serviceLabel || item.unit}] ${item.message}`)
      }
      return `${lines.join('\n')}\n`
    }

    /** Copies all currently filtered trace/log lines to the clipboard. */
    async function copyVisibleLogs() {
      try {
        await navigator.clipboard.writeText(buildTraceLogContent())
        stream.successMessage.value = t('Copied to clipboard')
      } catch {
        stream.errorMessage.value = t('Operation failed')
      }
    }

    /** Downloads the currently filtered call trace as a `.log` plain-text file. */
    function downloadTraceLog() {
      const content = buildTraceLogContent()
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      const callId = stream.tracedCall.value?.id
      a.href = url
      a.download = callId ? `call-${callId}-trace.log` : `system-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.log`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    }

    /** Formats event timestamp with uniform millisecond precision across all services. */
    function formatTime(/** @type {string} */ iso) {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return String(iso)
      const pad = (/** @type {number} */ n, len = 2) => String(n).padStart(len, '0')
      const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
      if (stream.tracedCall.value) return timePart
      const datePart = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`
      return `${datePart} ${timePart}`
    }

    onMounted(async () => {
      await stream.loadLogs(true)
      stream.startLogStream()
    })

    onUnmounted(() => {
      stream.stopLogStream()
    })

    return {
      ...stream,
      selectedUnit,
      unitsWithErrors,
      levelFilter,
      levelCounts,
      searchQuery,
      showResolved,
      filteredItems,
      paginatedItems,
      limit,
      offset,
      prevPage,
      nextPage,
      goToPage,
      copyVisibleLogs,
      downloadTraceLog,
      toggleServiceFilter,
      formatTime,
    }
  },
})
