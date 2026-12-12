// frontend/public/js/components/layout/SystemHeader.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Global application navigation bar component (`#tpl-system-header`).
 * Manages responsive navigation and user account dropdowns, light/dark theme persistence,
 * live backend health indicator polling (`healthStore`), and user logout.
 */

import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t } from '../../i18n/index.js'
import { authStore } from '../../stores/auth-store.js'
import { healthStore } from '../../stores/health-store.js'

/** @type {Record<string, string>} */
const ROLE_TITLES = {
  admin: 'Administrator',
  supervisor: 'Supervisor',
  controller: 'Controller',
}

/** Global top navigation bar component bound to `#tpl-system-header`. */
export const SystemHeader = {
  template: '#tpl-system-header',
  setup() {
    const router = useRouter()
    const route = useRoute()
    const isDark = ref(document.documentElement.classList.contains('dark'))
    const navMenuOpen = ref(false)
    /** @type {{ value: HTMLElement|null }} */
    const navMenuRef = ref(null)
    const userMenuOpen = ref(false)
    /** @type {{ value: HTMLElement|null }} */
    const userMenuRef = ref(null)

    const roleLabel = computed(() => {
      const base = ROLE_TITLES[authStore.role] || authStore.role || ''
      return base ? t(base) : ''
    })

    const isManageSectionActive = computed(() => {
      return ['/employees', '/biometrics', '/admin', '/admin/users', '/admin/audit', '/admin/logs'].includes(route.path)
    })

    const hasManageItems = computed(() => {
      return Boolean(authStore.canViewEmployees || authStore.canAccessAdmin)
    })

    function toggleNavMenu() {
      navMenuOpen.value = !navMenuOpen.value
      if (navMenuOpen.value) userMenuOpen.value = false
    }

    function closeNavMenu() {
      navMenuOpen.value = false
    }

    function toggleUserMenu() {
      userMenuOpen.value = !userMenuOpen.value
      if (userMenuOpen.value) navMenuOpen.value = false
    }

    function closeUserMenu() {
      userMenuOpen.value = false
    }

    /** Closes the user dropdown when keyboard focus leaves the menu container. */
    function handleUserFocusOut(/** @type {FocusEvent} */ event) {
      if (!userMenuOpen.value) return
      const nextFocused = /** @type {Node|null} */ (event.relatedTarget)
      if (!nextFocused || (userMenuRef.value && !userMenuRef.value.contains(nextFocused))) {
        userMenuOpen.value = false
      }
    }

    /** Dismisses open navigation or user dropdowns on outside click. */
    function handleDocumentClick(/** @type {MouseEvent} */ event) {
      const target = /** @type {Node|null} */ (event.target)
      if (navMenuOpen.value && navMenuRef.value && target && !navMenuRef.value.contains(target)) {
        navMenuOpen.value = false
      }
      if (userMenuOpen.value && userMenuRef.value && target && !userMenuRef.value.contains(target)) {
        userMenuOpen.value = false
      }
    }

    function handleDocumentKeydown(/** @type {KeyboardEvent} */ event) {
      if (event.key === 'Escape') {
        navMenuOpen.value = false
        userMenuOpen.value = false
      }
    }

    function toggleTheme() {
      const nextDark = !isDark.value
      isDark.value = nextDark
      document.documentElement.classList.toggle('dark', nextDark)
      localStorage.theme = nextDark ? 'dark' : 'light'
    }

    /** Maps subsystem health status (`'ok'`, `'degraded'`, `'down'`) to Tailwind indicator dot classes. */
    function statusDotClass(/** @type {string} */ status) {
      if (status === 'ok') return 'bg-emerald-500 ring-4 ring-emerald-200 dark:ring-emerald-500/20'
      if (status === 'degraded') return 'bg-amber-500 ring-4 ring-amber-200 dark:ring-amber-500/20'
      if (status === 'down') return 'bg-rose-500 ring-4 ring-rose-200 dark:ring-rose-500/20'
      return 'bg-slate-400 dark:bg-slate-500 ring-4 ring-slate-200 dark:ring-slate-700/40'
    }

    function handleLogout() {
      navMenuOpen.value = false
      userMenuOpen.value = false
      healthStore.stopPolling()
      authStore.logout()
      router.push('/login')
    }

    onMounted(() => {
      isDark.value = document.documentElement.classList.contains('dark')
      healthStore.startPolling(15000)
      document.addEventListener('click', handleDocumentClick)
      document.addEventListener('keydown', handleDocumentKeydown)
    })

    onUnmounted(() => {
      healthStore.stopPolling()
      document.removeEventListener('click', handleDocumentClick)
      document.removeEventListener('keydown', handleDocumentKeydown)
    })

    return {
      auth: authStore,
      health: healthStore,
      isDark,
      navMenuOpen,
      navMenuRef,
      userMenuOpen,
      userMenuRef,
      roleLabel,
      isManageSectionActive,
      hasManageItems,
      toggleNavMenu,
      closeNavMenu,
      toggleUserMenu,
      closeUserMenu,
      handleUserFocusOut,
      toggleTheme,
      statusDotClass,
      handleLogout,
    }
  },
}
