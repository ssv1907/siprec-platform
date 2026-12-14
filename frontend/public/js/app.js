// frontend/public/js/app.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Client-side Vue 3 SPA bootstrap (`frontend/public/js/app.js`).
 * Initializes the root Vue application, registers global i18n helpers (`$t`, `$i18n`)
 * and shared UI components, binds global `401` session expiration handling,
 * and mounts `#app` once `vue-router` is ready.
 */

import { createApp } from 'vue'
import { AppFooter } from './components/layout/footer.js'
import { AppHeader } from './components/layout/header.js'
import { AlertBanner, AsrProviderBadge, SseStatusBadge, TablePagination } from './components/uiPrimitives.js'
import { i18nState, refreshSupportedLocales, setUiLocale, SUPPORTED_UI_LOCALES, t } from './i18n/index.js'
import { router } from './router/index.js'
import { authStore } from './stores/auth-store.js'

const app = createApp({
  setup() {
    return { auth: authStore }
  },
})

app.config.globalProperties.$t = t
app.config.globalProperties.$i18n = {
  state: i18nState,
  locales: SUPPORTED_UI_LOCALES,
  setLocale: setUiLocale,
  refreshLocales: refreshSupportedLocales,
}

app.component('AlertBanner', AlertBanner)
app.component('SseStatusBadge', SseStatusBadge)
app.component('AsrProviderBadge', AsrProviderBadge)
app.component('TablePagination', TablePagination)
app.component('AppHeader', AppHeader)
app.component('AppFooter', AppFooter)
app.use(router)

// Redirect to /login and clear stale auth state whenever any API call returns HTTP 401
window.addEventListener('auth:unauthorized', () => {
  authStore.logout()
  router.push('/login')
})

router.isReady().then(() => {
  app.mount('#app')
})
