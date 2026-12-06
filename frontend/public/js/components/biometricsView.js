// frontend/public/js/components/biometricsView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 biometrics & Rolling Enrollment management view (`BiometricsView`, `#tpl-biometrics-view`).
 * Combines automated enrollment settings (`auto-enrollment-panel`), paginated employee selection
 * with bulk start/stop enrollment actions (`employees-table`), and voiceprint cosine duplicate
 * alerts (`voiceprint-duplicates-box`).
 */

import { computed, defineComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'
import { authStore } from '../stores/auth-store.js'
import { useDynamicPageLimit } from '../utils/formatters.js'
import { autoEnrollmentPanel } from './autoEnrollmentPanel.js'
import { employeesTable } from './employeesTable.js'
import { voiceprintDuplicatesBox } from './voiceprintDuplicatesBox.js'

/** @type {Readonly<Record<string, string>>} */
const ENROLLMENT_STATUS_LABELS = Object.freeze({
  pending: 'Awaiting voiceprint',
  enrolling: 'Enrollment in progress',
  enrolled: 'Voiceprint enrolled',
  permanent: 'Permanent recording',
})

/** Voice biometrics & Rolling Enrollment dashboard view component bound to `#tpl-biometrics-view`. */
export const biometricsView = defineComponent({
  name: 'BiometricsView',
  template: '#tpl-biometrics-view',
  components: {
    'auto-enrollment-panel': autoEnrollmentPanel,
    'employees-table': employeesTable,
    'voiceprint-duplicates-box': voiceprintDuplicatesBox,
  },
  setup() {
    /** @type {{ value: any[] }} */
    const employees = ref([])
    const total = ref(0)
    const offset = ref(0)
    const limit = useDynamicPageLimit({
      reservedPx: 430,
      rowHeightPx: 46,
      onLimitChange: () => {
        offset.value = 0
        loadEmployees()
      },
    })
    const searchQuery = ref('')
    const statusFilter = ref('')
    const includeInactive = ref(false)
    const shadowModeEnabled = ref(true)
    const sortBy = ref('fullName')
    const sortDir = ref('asc')

    const loading = ref(false)
    const errorMessage = ref('')
    const successMessage = ref('')
    /** @type {{ value: Array<number|string> }} */
    const selectedEmployeeIds = ref([])
    const bulkProcessing = ref(false)
    const selectedProfileUuid = ref('')
    const selectedMediaSource = ref(2)
    const duplicatesCount = ref(0)

    /** @type {{ value: any }} */
    const autoPanelRef = ref(null)
    /** @type {{ value: any }} */
    const duplicatesBoxRef = ref(null)

    /** @type {ReturnType<typeof setTimeout>|null} */
    let searchDebounceTimer = null

    const activeVisibleEmployees = computed(() => employees.value.filter((e) => e.is_active))

    const isAllVisibleSelected = computed(() => {
      if (activeVisibleEmployees.value.length === 0) return false
      return activeVisibleEmployees.value.every((e) => selectedEmployeeIds.value.includes(e.id))
    })

    // Determine whether the bulk toolbar action should start enrollment, stop enrollment, or remain disabled
    const bulkActionState = computed(() => {
      const list = employees.value.filter((e) => selectedEmployeeIds.value.includes(e.id))
      if (list.length === 0) return { enabled: false, mode: 'none', label: t('Select employees') }

      const enrollingCount = list.filter((e) => e.enrollment_status === 'enrolling').length
      if (enrollingCount > 0 && enrollingCount < list.length) {
        return { enabled: false, mode: 'mixed', label: t('Mixed statuses selected') }
      }
      if (enrollingCount === list.length) {
        return { enabled: true, mode: 'stop', label: `${t('Stop enrollment')} (${list.length})` }
      }
      const modeSuffix = shadowModeEnabled.value ? ' [Shadow]' : ''
      return {
        enabled: Boolean(selectedProfileUuid.value),
        mode: 'start',
        label: selectedProfileUuid.value ? `${t('Start enrollment')}${modeSuffix} (${list.length})` : t('Select Recording Profile'),
      }
    })

    function toggleSelectAllVisible(/** @type {boolean} */ checked) {
      const visibleIds = activeVisibleEmployees.value.map((e) => e.id)
      if (checked) {
        selectedEmployeeIds.value = [...new Set([...selectedEmployeeIds.value, ...visibleIds])]
      } else {
        const visibleSet = new Set(visibleIds)
        selectedEmployeeIds.value = selectedEmployeeIds.value.filter((id) => !visibleSet.has(id))
      }
    }

    function toggleSelectEmployee(/** @type {number|string} */ employeeId, /** @type {boolean} */ checked) {
      if (checked) {
        if (!selectedEmployeeIds.value.includes(employeeId)) {
          selectedEmployeeIds.value = [...selectedEmployeeIds.value, employeeId]
        }
      } else {
        selectedEmployeeIds.value = selectedEmployeeIds.value.filter((id) => id !== employeeId)
      }
    }

    /** Fetches paginated employees from `/api/employees` and prunes selection to visible active rows. */
    async function loadEmployees() {
      loading.value = true
      errorMessage.value = ''
      try {
        const params = new URLSearchParams({
          sortBy: sortBy.value,
          sortDir: sortDir.value,
          limit: String(limit.value),
          offset: String(offset.value),
          includeInactive: String(includeInactive.value),
        })
        if (searchQuery.value) params.set('q', searchQuery.value)
        if (statusFilter.value) params.set('status', statusFilter.value)

        const data = await apiRequest(`/api/employees?${params.toString()}`)
        employees.value = Array.isArray(data.employees) ? data.employees : []
        total.value = Number(data.total || 0)

        const visibleSet = new Set(activeVisibleEmployees.value.map((e) => e.id))
        selectedEmployeeIds.value = selectedEmployeeIds.value.filter((id) => visibleSet.has(id))
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      } finally {
        loading.value = false
      }
    }
    /** Starts or stops Rolling Enrollment across all currently selected employees via `/api/employees/:id/enroll/*`. */
    async function executeBulkEnrollmentAction() {
      const state = bulkActionState.value
      if (!state.enabled || bulkProcessing.value) return

      const targetIds = [...selectedEmployeeIds.value]
      bulkProcessing.value = true
      errorMessage.value = ''
      successMessage.value = ''

      let okCount = 0
      /** @type {string[]} */
      const errors = []
      for (const employeeId of targetIds) {
        try {
          if (state.mode === 'start') {
            const res = await apiRequest(`/api/employees/${employeeId}/enroll/start`, {
              method: 'POST',
              body: JSON.stringify({
                recordingProfileUuid: selectedProfileUuid.value,
                recordingMediaSource: Number(selectedMediaSource.value) || 2,
                shadowMode: Boolean(shadowModeEnabled.value),
              }),
            })
            if (Array.isArray(res.failedEndpoints) && res.failedEndpoints.length > 0) {
              for (const fe of res.failedEndpoints) {
                errors.push(`${fe.deviceName} (${fe.dn}): ${fe.error}`)
              }
            }
          } else {
            const res = await apiRequest(`/api/employees/${employeeId}/enroll/stop`, { method: 'POST' })
            if (Array.isArray(res.failedEndpoints) && res.failedEndpoints.length > 0) {
              for (const fe of res.failedEndpoints) {
                errors.push(`${fe.deviceName} (${fe.dn}): ${fe.error}`)
              }
            }
          }
          okCount += 1
        } catch (/** @type {any} */ err) {
          errors.push(`ID ${employeeId}: ${err.message}`)
        }
      }

      bulkProcessing.value = false
      selectedEmployeeIds.value = []
      if (errors.length > 0) errorMessage.value = `${t('CUCM Errors')} (${errors.length}): ${errors.join('; ')}`
      if (okCount > 0) {
        const modeLabel = shadowModeEnabled.value ? ' (Shadow Mode)' : ''
        successMessage.value = state.mode === 'start' ? `${t('Enrollment')}${modeLabel} ${t('started for')} ${okCount} ${t('employees.')}` : `${t('Enrollment stopped for')} ${okCount} ${t('employees.')}`
      }

      await loadEmployees()
      await autoPanelRef.value?.loadSettings?.()
    }

    function toggleSort(/** @type {string} */ columnKey) {
      if (sortBy.value === columnKey) {
        sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
      } else {
        sortBy.value = columnKey
        sortDir.value = 'asc'
      }
      offset.value = 0
      loadEmployees()
    }

    function sortIndicator(/** @type {string} */ columnKey) {
      return sortBy.value === columnKey ? (sortDir.value === 'asc' ? '↑' : '↓') : ''
    }

    function formatEnrollmentStatus(/** @type {string} */ status) {
      const base = ENROLLMENT_STATUS_LABELS[status] || status || '—'
      return base === '—' ? '—' : t(base)
    }

    function showError(/** @type {string} */ msg) {
      errorMessage.value = msg
    }

    function showSuccess(/** @type {string} */ msg) {
      successMessage.value = msg
    }

    function refreshDuplicates() {
      duplicatesBoxRef.value?.loadDuplicates?.()
    }

    watch(searchQuery, () => {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
      searchDebounceTimer = setTimeout(() => {
        offset.value = 0
        loadEmployees()
      }, 300)
    })

    watch([statusFilter, includeInactive], () => {
      offset.value = 0
      loadEmployees()
    })

    function prevPage() {
      if (offset.value === 0) return
      offset.value = Math.max(0, offset.value - limit.value)
      loadEmployees()
    }

    function nextPage() {
      if (offset.value + limit.value >= total.value) return
      offset.value += limit.value
      loadEmployees()
    }

    function goToPage(/** @type {number|string} */ page) {
      offset.value = Math.max(0, (Number(page) - 1) * limit.value)
      loadEmployees()
    }

    onMounted(() => {
      loadEmployees()
    })

    onUnmounted(() => {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
    })

    return {
      auth: authStore,
      employees,
      total,
      limit,
      offset,
      searchQuery,
      statusFilter,
      includeInactive,
      shadowModeEnabled,
      loading,
      errorMessage,
      successMessage,
      selectedEmployeeIds,
      isAllVisibleSelected,
      bulkProcessing,
      selectedProfileUuid,
      selectedMediaSource,
      duplicatesCount,
      autoPanelRef,
      duplicatesBoxRef,
      bulkActionState,
      loadEmployees,
      toggleSelectAllVisible,
      toggleSelectEmployee,
      executeBulkEnrollmentAction,
      toggleSort,
      sortIndicator,
      formatEnrollmentStatus,
      showError,
      showSuccess,
      refreshDuplicates,
      prevPage,
      nextPage,
      goToPage,
    }
  },
})
