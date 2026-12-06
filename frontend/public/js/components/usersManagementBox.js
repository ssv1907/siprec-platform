// frontend/public/js/components/usersManagementBox.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 RBAC user administration box (`UsersManagementBox`, `#tpl-users-management-box`).
 * Provides debounced Active Directory user lookup (`/api/users/ad-search`), user creation,
 * last-active-admin protection, and supervisor-to-controller hierarchy assignment.
 */

import { computed, defineComponent, onUnmounted, reactive, ref, watch } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'

/** User & supervisor-controller hierarchy management component bound to `#tpl-users-management-box`. */
export const usersManagementBox = defineComponent({
  name: 'UsersManagementBox',
  template: '#tpl-users-management-box',
  props: {
    users: { type: Array, default: () => [] },
    creating: { type: Boolean, default: false },
    busyUserId: { type: [Number, String], default: null },
  },
  emits: ['create-user', 'update-user', 'delete-user'],
  setup(props, { emit }) {
    const newUser = reactive({
      username: '',
      fullName: '',
      role: 'controller',
      supervisorId: '',
    })

    const adQuery = ref('')
    /** @type {{ value: any[] }} */
    const adResults = ref([])
    const adSearching = ref(false)
    const adDropdownOpen = ref(false)
    /** @type {ReturnType<typeof setTimeout>|null} */
    let searchTimer = null

    watch(adQuery, (val) => {
      const q = String(val || '').trim()
      if (searchTimer) clearTimeout(searchTimer)
      if (q.length < 2) {
        adResults.value = []
        adDropdownOpen.value = false
        return
      }
      searchTimer = setTimeout(async () => {
        adSearching.value = true
        try {
          const data = await apiRequest(`/api/users/ad-search?q=${encodeURIComponent(q)}`)
          adResults.value = Array.isArray(data.users) ? data.users : []
          adDropdownOpen.value = true
        } catch {
          adResults.value = []
        } finally {
          adSearching.value = false
        }
      }, 280)
    })

    function selectAdUser(/** @type {any} */ item) {
      newUser.username = item.username
      newUser.fullName = item.fullName || item.username
      adQuery.value = `${item.fullName || item.username} (${item.username})`
      adDropdownOpen.value = false
    }

    function clearAdSelection() {
      newUser.username = ''
      newUser.fullName = ''
      adQuery.value = ''
      adResults.value = []
      adDropdownOpen.value = false
    }

    const supervisors = computed(() => /** @type {any[]} */ (props.users).filter((u) => u.role === 'supervisor'))

    const controllers = computed(() => /** @type {any[]} */ (props.users).filter((u) => u.role === 'controller'))

    const activeAdminsCount = computed(() => /** @type {any[]} */ (props.users).filter((u) => u.role === 'admin' && u.is_active).length)

    /** Returns `true` if `u` is the sole remaining active administrator and cannot be deleted/deactivated. */
    function isLastActiveAdmin(/** @type {any} */ u) {
      return Boolean(u && u.role === 'admin' && u.is_active && activeAdminsCount.value <= 1)
    }

    const subordinatesMap = computed(() => {
      /** @type {Map<number, any[]>} */
      const map = new Map()
      for (const u of /** @type {any[]} */ (props.users)) {
        if (u.role === 'controller' && u.supervisor_id) {
          const key = Number(u.supervisor_id)
          if (!map.has(key)) map.set(key, [])
          map.get(key)?.push(u)
        }
      }
      return map
    })

    function getSubordinates(/** @type {number|string} */ supervisorId) {
      return subordinatesMap.value.get(Number(supervisorId)) || []
    }

    function getAvailableControllersForSupervisor(/** @type {number|string} */ supervisorId) {
      const supId = Number(supervisorId)
      return controllers.value.filter((c) => Number(c.supervisor_id) !== supId)
    }

    function assignControllerToSupervisor(/** @type {number|string} */ supervisorId, /** @type {number|string} */ controllerIdRaw) {
      if (!controllerIdRaw) return
      emit('update-user', {
        id: Number(controllerIdRaw),
        supervisorId: Number(supervisorId),
      })
    }

    function unassignController(/** @type {number|string} */ controllerId) {
      emit('update-user', {
        id: Number(controllerId),
        supervisorId: null,
      })
    }

    function createUser() {
      if (!newUser.username) return
      const supId = newUser.role === 'controller' && newUser.supervisorId ? Number(newUser.supervisorId) : null
      emit('create-user', {
        username: newUser.username,
        fullName: newUser.fullName,
        role: newUser.role,
        supervisorId: supId,
      })
      clearAdSelection()
      newUser.supervisorId = ''
    }

    onUnmounted(() => {
      if (searchTimer) clearTimeout(searchTimer)
    })

    function confirmDelete(/** @type {any} */ u) {
      if (isLastActiveAdmin(u)) return
      const label = u.full_name ? `${u.full_name} (${u.username})` : u.username
      if (window.confirm(`${t('Delete user')} ${label}?`)) {
        emit('delete-user', { id: u.id, username: u.username })
      }
    }

    return {
      newUser,
      confirmDelete,
      adQuery,
      adResults,
      adSearching,
      adDropdownOpen,
      selectAdUser,
      clearAdSelection,
      supervisors,
      isLastActiveAdmin,
      getSubordinates,
      getAvailableControllersForSupervisor,
      assignControllerToSupervisor,
      unassignController,
      createUser,
    }
  },
})
