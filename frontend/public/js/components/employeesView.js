// frontend/public/js/components/employeesView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 employee call-recording management view (`EmployeesView`, `#tpl-employees-view`).
 * Displays corporate employees and their CUCM SIP endpoints (`employees-recording-table`),
 * manages multi-endpoint selection, loads CUCM recording profiles for admins and supervisors,
 * dispatches bulk enable/disable recording updates, and assigns/unassigns endpoints to RBAC controllers.
 */

import { computed, defineComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'
import { authStore } from '../stores/auth-store.js'
import { useDynamicPageLimit } from '../utils/formatters.js'
import { employeesRecordingTable } from './employeesRecordingTable.js'

/** Employees & CUCM recording management view component bound to `#tpl-employees-view`. */
export const employeesView = defineComponent({
  name: 'EmployeesView',
  template: '#tpl-employees-view',
  components: {
    'employees-recording-table': employeesRecordingTable,
  },
  setup() {
    /** @type {{ value: any[] }} */
    const employees = ref([])
    const total = ref(0)
    const offset = ref(0)
    const limit = useDynamicPageLimit({
      reservedPx: 255,
      rowHeightPx: 46,
      onLimitChange: () => {
        offset.value = 0
        loadEmployees()
      },
    })
    const searchQuery = ref('')
    const recFilter = ref('')
    const assignmentFilter = ref('')
    const sortBy = ref('fullName')
    const sortDir = ref('asc')

    const loading = ref(false)
    const errorMessage = ref('')
    const successMessage = ref('')
    /** @type {{ value: Array<number|string> }} */
    const selectedEndpointIds = ref([])
    const bulkProcessing = ref(false)
    /** @type {{ value: Array<{ uuid: string, name: string }> }} */
    const recordingProfiles = ref([])
    const selectedProfileUuid = ref('')
    const selectedMediaSource = ref(2)

    /** @type {{ value: any[] }} */
    const assignableControllers = ref([])
    const selectedControllerId = ref('')
    const assignProcessing = ref(false)

    /** @type {ReturnType<typeof setTimeout>|null} */
    let searchDebounceTimer = null

    /** Maps every visible endpoint ID to `{ endpoint, employeeId }`. */
    const visibleEndpointsMap = computed(() => {
      /** @type {Map<number|string, { endpoint: any, employeeId: number|string }>} */
      const map = new Map()
      for (const emp of employees.value) {
        const eps = Array.isArray(emp.endpoints) ? emp.endpoints : []
        for (const ep of eps) {
          map.set(ep.id, { endpoint: ep, employeeId: emp.id })
        }
      }
      return map
    })

    const isAllVisibleSelected = computed(() => {
      const allIds = [...visibleEndpointsMap.value.keys()]
      if (allIds.length === 0) return false
      return allIds.every((id) => selectedEndpointIds.value.includes(id))
    })

    // Determine whether selected endpoints are uniformly unrecorded ('start'), recorded ('stop'), or mixed
    const bulkActionState = computed(() => {
      const chosen = selectedEndpointIds.value.map((id) => visibleEndpointsMap.value.get(id)?.endpoint).filter(Boolean)

      if (chosen.length === 0) {
        return { enabled: false, mode: 'none', label: t('Select devices') }
      }

      const activeRecCount = chosen.filter((ep) => Number(ep.recFlag ?? ep.rec_flag ?? 0) === 1 || Number(ep.recFlag ?? ep.rec_flag ?? 0) === 2).length
      if (activeRecCount > 0 && activeRecCount < chosen.length) {
        return { enabled: false, mode: 'mixed', label: t('Mixed recording states') }
      }
      if (activeRecCount === chosen.length) {
        return { enabled: true, mode: 'stop', label: `${t('Disable Recording')} (${chosen.length})` }
      }
      return {
        enabled: Boolean(selectedProfileUuid.value),
        mode: 'start',
        label: selectedProfileUuid.value ? `${t('Enable Recording')} (${chosen.length})` : t('Select Recording Profile'),
      }
    })

    function toggleSelectAllVisible(/** @type {boolean} */ checked) {
      const visibleIds = [...visibleEndpointsMap.value.keys()]
      if (checked) {
        selectedEndpointIds.value = [...new Set([...selectedEndpointIds.value, ...visibleIds])]
      } else {
        const visibleSet = new Set(visibleIds)
        selectedEndpointIds.value = selectedEndpointIds.value.filter((id) => !visibleSet.has(id))
      }
    }

    function toggleSelectEmployee(/** @type {any} */ emp, /** @type {boolean} */ checked) {
      const empEpIds = (Array.isArray(emp?.endpoints) ? emp.endpoints : []).map((/** @type {any} */ ep) => ep.id)
      if (empEpIds.length === 0) return
      if (checked) {
        selectedEndpointIds.value = [...new Set([...selectedEndpointIds.value, ...empEpIds])]
      } else {
        const empSet = new Set(empEpIds)
        selectedEndpointIds.value = selectedEndpointIds.value.filter((id) => !empSet.has(id))
      }
    }

    function toggleSelectEndpoint(/** @type {number|string} */ endpointId, /** @type {boolean} */ checked) {
      if (checked) {
        if (!selectedEndpointIds.value.includes(endpointId)) {
          selectedEndpointIds.value = [...selectedEndpointIds.value, endpointId]
        }
      } else {
        selectedEndpointIds.value = selectedEndpointIds.value.filter((id) => id !== endpointId)
      }
    }
    /** Loads CUCM recording profiles and default media source settings for administrators and supervisors. */
    async function loadRecordingProfiles() {
      if (!authStore.canViewEmployees) return
      try {
        const [profilesRes, settingsRes] = await Promise.all([apiRequest('/api/cucm/recording-profiles'), apiRequest('/api/employees/auto-enrollment').catch(() => null)])
        recordingProfiles.value = Array.isArray(profilesRes.profiles) ? profilesRes.profiles : []
        const savedUuid = settingsRes?.settings?.recordingProfileUuid || ''
        if (savedUuid && recordingProfiles.value.some((p) => p.uuid === savedUuid)) {
          selectedProfileUuid.value = savedUuid
        } else if (!selectedProfileUuid.value && recordingProfiles.value.length > 0) {
          selectedProfileUuid.value = recordingProfiles.value.at(0)?.uuid || ''
        }
        if (settingsRes?.settings?.recordingMediaSource) {
          selectedMediaSource.value = Number(settingsRes.settings.recordingMediaSource) || 2
        }
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load CUCM profiles')
      }
    }

    /** Loads active controllers assignable by the current supervisor or administrator. */
    async function loadAssignableControllers() {
      if (!authStore.canAssignDevices) return
      try {
        const data = await apiRequest('/api/employees/controllers')
        assignableControllers.value = Array.isArray(data.controllers) ? data.controllers : []
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      }
    }

    /** Fetches paginated active employees and their CUCM lines from `/api/employees`. */
    async function loadEmployees() {
      loading.value = true
      errorMessage.value = ''
      try {
        const params = new URLSearchParams({
          sortBy: sortBy.value,
          sortDir: sortDir.value,
          limit: String(limit.value),
          offset: String(offset.value),
          includeInactive: 'false',
        })
        if (searchQuery.value) params.set('q', searchQuery.value)
        if (recFilter.value) params.set('recFilter', recFilter.value)
        if (assignmentFilter.value) params.set('assignmentFilter', assignmentFilter.value)

        const data = await apiRequest(`/api/employees?${params.toString()}`)
        employees.value = Array.isArray(data.employees) ? data.employees : []
        total.value = Number(data.total || 0)

        const validIds = new Set()
        for (const emp of employees.value) {
          for (const ep of emp.endpoints || []) validIds.add(ep.id)
        }
        selectedEndpointIds.value = selectedEndpointIds.value.filter((id) => validIds.has(id))
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      } finally {
        loading.value = false
      }
    }

    /** Groups selected endpoints by employee and applies CUCM recording changes via `/api/employees/:id/recording`. */
    async function executeBulkRecordingAction() {
      const state = bulkActionState.value
      if (!state.enabled || bulkProcessing.value) return

      /** @type {Map<number|string, Array<number|string>>} */
      const byEmployee = new Map()
      for (const epId of selectedEndpointIds.value) {
        const meta = visibleEndpointsMap.value.get(epId)
        if (!meta) continue
        if (!byEmployee.has(meta.employeeId)) byEmployee.set(meta.employeeId, [])
        byEmployee.get(meta.employeeId)?.push(epId)
      }

      bulkProcessing.value = true
      errorMessage.value = ''
      successMessage.value = ''

      let okDevices = 0
      /** @type {string[]} */
      const errors = []
      const enable = state.mode === 'start'

      for (const [employeeId, epIds] of byEmployee.entries()) {
        try {
          const res = await apiRequest(`/api/employees/${employeeId}/recording`, {
            method: 'POST',
            body: JSON.stringify({
              endpointIds: epIds,
              enable,
              recordingProfileUuid: enable ? selectedProfileUuid.value : null,
              recordingMediaSource: Number(selectedMediaSource.value) || 2,
            }),
          })
          okDevices += Number(res.endpointsUpdated || 0)
          if (Array.isArray(res.failedEndpoints) && res.failedEndpoints.length > 0) {
            for (const fe of res.failedEndpoints) {
              errors.push(`${fe.deviceName} (${fe.dn}): ${fe.error}`)
            }
          }
        } catch (/** @type {any} */ err) {
          errors.push(`ID ${employeeId}: ${err.message}`)
        }
      }

      bulkProcessing.value = false
      selectedEndpointIds.value = []
      if (errors.length > 0) errorMessage.value = `${t('CUCM Errors')} (${errors.length}): ${errors.join('; ')}`
      if (okDevices > 0) {
        successMessage.value = enable ? `${t('Recording enabled for')} ${okDevices} ${t('devices.')}` : `${t('Recording disabled for')} ${okDevices} ${t('devices.')}`
      }

      await Promise.all([loadEmployees(), loadRecordingProfiles()])
    }

    /** Assigns selected endpoints to `selectedControllerId` (strict 1:1 exclusivity enforced by API). */
    async function assignSelectedEndpoints() {
      if (selectedEndpointIds.value.length === 0 || !selectedControllerId.value || assignProcessing.value) return
      assignProcessing.value = true
      errorMessage.value = ''
      successMessage.value = ''
      try {
        const res = await apiRequest('/api/employees/endpoints/assign', {
          method: 'POST',
          body: JSON.stringify({
            endpointIds: selectedEndpointIds.value,
            controllerId: Number(selectedControllerId.value),
          }),
        })
        const ctrlName = res.controller?.fullName || res.controller?.username || ''
        successMessage.value = `${t('Assigned devices')}: ${res.updatedCount} → ${ctrlName}`
        selectedEndpointIds.value = []
        await loadEmployees()
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        assignProcessing.value = false
      }
    }

    /** Explicitly unassigns a single endpoint from its current controller. */
    async function unassignEndpoint(/** @type {number|string} */ endpointId) {
      if (assignProcessing.value) return
      assignProcessing.value = true
      errorMessage.value = ''
      successMessage.value = ''
      try {
        await apiRequest('/api/employees/endpoints/assign', {
          method: 'POST',
          body: JSON.stringify({
            endpointIds: [Number(endpointId)],
            controllerId: null,
          }),
        })
        successMessage.value = t('Device unassigned')
        await loadEmployees()
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        assignProcessing.value = false
      }
    }

    function toggleSort(/** @type {string} */ columnKey) {
      if (sortBy.value === columnKey) {
        sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
      } else {
        sortBy.value = columnKey
        sortDir.value = columnKey === 'recordingStatus' ? 'desc' : 'asc'
      }
      offset.value = 0
      loadEmployees()
    }

    function sortIndicator(/** @type {string} */ columnKey) {
      return sortBy.value === columnKey ? (sortDir.value === 'asc' ? '↑' : '↓') : ''
    }

    watch(searchQuery, () => {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
      searchDebounceTimer = setTimeout(() => {
        offset.value = 0
        loadEmployees()
      }, 300)
    })

    watch([recFilter, assignmentFilter], () => {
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
      loadRecordingProfiles()
      loadAssignableControllers()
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
      recFilter,
      assignmentFilter,
      loading,
      errorMessage,
      successMessage,
      selectedEndpointIds,
      isAllVisibleSelected,
      bulkProcessing,
      recordingProfiles,
      selectedProfileUuid,
      selectedMediaSource,
      bulkActionState,
      assignableControllers,
      selectedControllerId,
      assignProcessing,
      loadEmployees,
      toggleSelectAllVisible,
      toggleSelectEmployee,
      toggleSelectEndpoint,
      executeBulkRecordingAction,
      assignSelectedEndpoints,
      unassignEndpoint,
      toggleSort,
      sortIndicator,
      prevPage,
      nextPage,
      goToPage,
    }
  },
})

