// frontend/public/js/components/auth/LoginView.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 login screen component (`#tpl-login-view`).
 * Submits local or Active Directory credentials via `authStore.login`
 * and redirects authenticated users to `/active`.
 */

import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../../i18n/index.js'
import { authStore } from '../../stores/auth-store.js'

/** Login view component bound to the `#tpl-login-view` HTML template. */
export const LoginView = {
  template: '#tpl-login-view',
  setup() {
    const router = useRouter()
    const username = ref('')
    const password = ref('')
    const submitting = ref(false)
    const errorMessage = ref('')

    async function submitLogin() {
      errorMessage.value = ''
      submitting.value = true
      try {
        await authStore.login(username.value, password.value)
        router.push('/active')
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to sign in')
      } finally {
        submitting.value = false
      }
    }

    return {
      username,
      password,
      submitting,
      errorMessage,
      submitLogin,
    }
  },
}
