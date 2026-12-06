// frontend/public/js/components/adminView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 administration view component (`AdminView`, `#tpl-admin-view`).
 * Manages global AI runtime configuration (voice biometrics, Whisper & Llama model selection,
 * translation language, external GPU ASR burst offload) and delegates RBAC user CRUD to `users-management-box`.
 */

import { defineComponent, onMounted, reactive, ref } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'
import { usersManagementBox } from './usersManagementBox.js'

/** Administration view component bound to `#tpl-admin-view`. */
export const adminView = defineComponent({
  name: 'AdminView',
  template: '#tpl-admin-view',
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
    const aiLoading = ref(false)
    const aiSaving = ref(false)
    /** @type {{ value: any[] }} */
    const whisperModels = ref([])
    /** @type {{ value: any[] }} */
    const llmModels = ref([])
    const supportedLanguages = ref([
      { code: 'ru', label: 'Russian' },
      { code: 'en', label: 'English' },
      { code: 'es', label: 'Spanish' },
    ])
    const aiForm = reactive({
      biometricsEnabled: true,
      whisperModel: 'ggml-large-v3-turbo-q8_0.bin',
      llmEnabled: true,
      llmModel: 'gemma-2-9b-it-Q4_K_M.gguf',
      translationEnabled: false,
      translationTargetLang: 'ru',
      externalAsrEnabled: false,
      externalAsrMode: 'off',
      externalAsrMinDurationSec: 300,
      externalAsrQueueThreshold: 10,
      externalAsrCallTypes: ['1on1', 'adhoc', 'conference'],
    })

    /** Fetches current AI runtime settings, discovered GGUF/GGML models, and supported languages. */
    async function loadAiSettings() {
      aiLoading.value = true
      try {
        const data = await apiRequest('/api/settings/ai')
        if (data.settings) Object.assign(aiForm, data.settings)
        if (Array.isArray(data.whisperModels)) {
          whisperModels.value = data.whisperModels
        }
        if (Array.isArray(data.llmModels)) {
          llmModels.value = data.llmModels
        }
        if (Array.isArray(data.supportedLanguages) && data.supportedLanguages.length > 0) {
          supportedLanguages.value = data.supportedLanguages.filter((/** @type {any} */ i) => i && typeof i.code === 'string' && i.code.trim())
        }
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
      } finally {
        aiLoading.value = false
      }
    }

    /** Persists updated AI runtime settings to `/api/settings/ai`. */
    async function saveAiSettings() {
      aiSaving.value = true
      errorMessage.value = ''
      successMessage.value = ''
      try {
        const data = await apiRequest('/api/settings/ai', {
          method: 'PUT',
          body: JSON.stringify({ ...aiForm }),
        })
        if (data.settings) Object.assign(aiForm, data.settings)
        successMessage.value = t('Saved successfully')
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Operation failed')
      } finally {
        aiSaving.value = false
      }
    }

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
      loadAiSettings()
      loadUsers()
    })

    return {
      users,
      creatingUser,
      busyUserId,
      errorMessage,
      successMessage,
      aiLoading,
      aiSaving,
      whisperModels,
      llmModels,
      supportedLanguages,
      aiForm,
      saveAiSettings,
      handleCreateUser,
      handleUpdateUser,
      handleDeleteUser,
    }
  },
})
