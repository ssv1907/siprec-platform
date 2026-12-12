// frontend/public/js/components/usersHierarchyView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 RBAC user & Active Directory hierarchy view (`UsersHierarchyView`, `#tpl-users-hierarchy-view`).
 * Loads platform users from `/api/users` and delegates AD search, role changes,
 * and supervisor-controller bindings to `users-management-box`.
 */

import { defineComponent, onMounted, ref } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'
import { usersManagementBox } from './usersManagementBox.js'

/** Standalone `/admin/users` view component bound to `#tpl-users-hierarchy-view`. */
export const usersHierarchyView = defineComponent({
  name: 'UsersHierarchyView',
  template: '#tpl-users-hierarchy-view',
  components: {
    'users-management-box': usersManagementBox,
  },
  setup() {
    /** @type {{ value: any[] }} */
    const users = ref([])
    const creatingUser = ref(false)
    /** @type {{ value: number|string|null }} */
    const busyUserId = ref(null)
    const errorMessage = ref('')
    const successMessage = ref('')

    /** Loads all platform RBAC user accounts from `/api/users`. */
    async function loadUsers() {
      try {
        const data = await apiRequest('/api/users')
        users.value = Array.isArray(data.users) ? data.users : []
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      }
    }

    /** Creates a new platform user (`local` or `ldap`) and refreshes the users list. */
    async function handleCreateUser(/** @type {any} */ payload) {
      creatingUser.value = true
      errorMessage.value = ''
      successMessage.value = ''
      try {
        await apiRequest('/api/users', {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        successMessage.value = `User ${payload.username} added (${payload.role}).`
        await loadUsers()
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        creatingUser.value = false
      }
    }

    /** Updates a user's role, active state, or assigned supervisor via `PATCH /api/users/:id`. */
    async function handleUpdateUser(/** @type {{ id: number|string, role?: string, isActive?: boolean, supervisorId?: number|string|null }} */ { id, role, isActive, supervisorId }) {
      busyUserId.value = id
      errorMessage.value = ''
      successMessage.value = ''
      try {
        /** @type {Record<string, any>} */
        const body = {}
        if (role !== undefined) body.role = role
        if (isActive !== undefined) body.isActive = isActive
        if (supervisorId !== undefined) body.supervisorId = supervisorId
        await apiRequest(`/api/users/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        })
        successMessage.value = t('Saved successfully')
        await loadUsers()
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        busyUserId.value = null
      }
    }

    /** Deletes a platform user account via `DELETE /api/users/:id`. */
    async function handleDeleteUser(/** @type {{ id: number|string, username?: string }} */ { id, username }) {
      busyUserId.value = id
      errorMessage.value = ''
      successMessage.value = ''
      try {
        await apiRequest(`/api/users/${id}`, { method: 'DELETE' })
        successMessage.value = `User ${username || id} deleted.`
        await loadUsers()
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        busyUserId.value = null
      }
    }

    onMounted(() => {
      loadUsers()
    })

    return {
      users,
      creatingUser,
      busyUserId,
      errorMessage,
      successMessage,
      handleCreateUser,
      handleUpdateUser,
      handleDeleteUser,
    }
  },
})
