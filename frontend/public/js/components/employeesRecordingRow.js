// frontend/public/js/components/employeesRecordingRow.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 table row component (`EmployeesRecordingRow`, `#tpl-employees-recording-row`)
 * for employee CUCM line recording status and controller assignments. Tracks multi-endpoint
 * selection state, aggregates recording flags (`on`, `partial`, `selective`, `off`, `none`),
 * detects mixed recording profiles or media sources across an employee's lines, highlights
 * inconsistent rows, and renders per-endpoint `Supervisor — Controller / Date` assignment controls.
 */

import { computed, defineComponent, onMounted, onUnmounted, ref } from 'vue'
import { t } from '../i18n/index.js'
import { authStore } from '../stores/auth-store.js'

/** Employee recording table row component bound to `#tpl-employees-recording-row`. */
export const employeesRecordingRow = defineComponent({
  name: 'EmployeesRecordingRow',
  template: '#tpl-employees-recording-row',
  props: {
    emp: { type: Object, required: true },
    selectedEndpointIds: { type: Array, required: true },
    canSelect: { type: Boolean, default: false },
    assignProcessing: { type: Boolean, default: false },
  },
  emits: ['toggle-select-employee', 'toggle-select-endpoint', 'unassign-endpoint'],
  setup(props) {
    const isDark = ref(document.documentElement.classList.contains('dark'))
    /** @type {MutationObserver|null} */
    let themeObserver = null

    onMounted(() => {
      themeObserver = new MutationObserver(() => {
        isDark.value = document.documentElement.classList.contains('dark')
      })
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    })

    onUnmounted(() => {
      themeObserver?.disconnect()
    })

    const endpoints = computed(() => (Array.isArray(props.emp?.endpoints) ? props.emp.endpoints : []))

    const isAllChecked = computed(() => {
      if (endpoints.value.length === 0) return false
      return endpoints.value.every((ep) => props.selectedEndpointIds.includes(ep.id))
    })

    const isIndeterminate = computed(() => {
      if (endpoints.value.length === 0) return false
      const selectedCnt = endpoints.value.filter((ep) => props.selectedEndpointIds.includes(ep.id)).length
      return selectedCnt > 0 && selectedCnt < endpoints.value.length
    })

    const uniqueProfiles = computed(() => {
      /** @type {Set<string>} */
      const names = new Set()
      for (const ep of endpoints.value) {
        const label = ep.recProfileName || (ep.recProfileUuid ? 'Profile' : '')
        if (label) names.add(label)
      }
      return [...names]
    })

    const hasMixedProfiles = computed(() => {
      if (endpoints.value.length <= 1) return false
      const keys = new Set(endpoints.value.map((ep) => ep.recProfileName || ep.recProfileUuid || '__none__'))
      return keys.size > 1
    })

    const hasMixedMediaSources = computed(() => {
      if (endpoints.value.length <= 1) return false
      const sources = new Set(endpoints.value.map((ep) => Number(ep.recMediaSource ?? ep.rec_media_source ?? 0)))
      return sources.size > 1
    })

    const recordingSummary = computed(() => {
      if (endpoints.value.length === 0) return { state: 'none', activeCount: 0, totalCount: 0 }
      let activeCount = 0
      let selectiveCount = 0
      for (const ep of endpoints.value) {
        const flag = Number(ep.recFlag ?? ep.rec_flag ?? 0)
        if (flag === 1) activeCount += 1
        else if (flag === 2) selectiveCount += 1
      }
      if (activeCount > 0 && activeCount === endpoints.value.length) {
        return { state: 'on', activeCount, totalCount: endpoints.value.length }
      }
      if (activeCount > 0) {
        return { state: 'partial', activeCount, totalCount: endpoints.value.length }
      }
      if (selectiveCount > 0) {
        return { state: 'selective', activeCount: selectiveCount, totalCount: endpoints.value.length }
      }
      return { state: 'off', activeCount: 0, totalCount: endpoints.value.length }
    })

    const isRowHighlighted = computed(() => {
      return hasMixedProfiles.value || hasMixedMediaSources.value || recordingSummary.value.state === 'partial'
    })

    const rowHighlightStyle = computed(() => {
      if (!isRowHighlighted.value) return null
      return isDark.value ? { backgroundColor: 'rgba(244, 63, 94, 0.35)' } : { backgroundColor: 'rgba(254, 243, 199, 0.9)' }
    })

    /** Returns `true` if the current user is permitted to unassign `ep` from its controller. */
    function canUnassignEndpoint(/** @type {any} */ ep) {
      if (!ep?.assignment) return false
      if (authStore.role === 'admin') return true
      if (authStore.role === 'supervisor') {
        return Number(ep.assignment.controllerSupervisorId) === Number(authStore.user?.id)
      }
      return false
    }

    /** Formats an ISO timestamp string into compact local `DD.MM.YYYY HH:MM`. */
    function formatAssignmentDate(/** @type {string|null|undefined} */ raw) {
      if (!raw) return ''
      const d = new Date(raw)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (/** @type {number} */ n) => String(n).padStart(2, '0')
      return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /** Translates the assigner's RBAC role (`'admin'`, `'supervisor'`) into a short UI label. */
    function formatAssignerRole(/** @type {string|null|undefined} */ role) {
      if (role === 'admin') return t('Admin')
      if (role === 'supervisor') return t('Supervisor')
      return ''
    }

    return {
      endpoints,
      isAllChecked,
      isIndeterminate,
      uniqueProfiles,
      hasMixedProfiles,
      hasMixedMediaSources,
      recordingSummary,
      isRowHighlighted,
      rowHighlightStyle,
      canUnassignEndpoint,
      formatAssignmentDate,
      formatAssignerRole,
    }
  },
})
