// frontend/public/js/router/index.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Client-side Vue Router configuration (`frontend/public/js/router/index.js`).
 * Defines HTML5 history routes for active/archive calls, employees, biometrics, and admin/user panels,
 * and enforces authentication plus RBAC route guards (`requireEmployees`, `requireUsers`, `requireAdmin`).
 */

import { createRouter, createWebHistory } from 'vue-router'
import { activeCallsView } from '../components/activeCallsView.js'
import { adminView } from '../components/adminView.js'
import { archiveCallsView } from '../components/archiveCallsView.js'
import { auditLogsView } from '../components/auditLogsView.js'
import { LoginView } from '../components/auth/LoginView.js'
import { biometricsView } from '../components/biometricsView.js'
import { employeesView } from '../components/employeesView.js'
import { systemLogsView } from '../components/systemLogsView.js'
import { usersHierarchyView } from '../components/usersHierarchyView.js'
import { authStore } from '../stores/auth-store.js'

const routes = [
  { path: '/', redirect: '/active' },
  { path: '/login', component: LoginView, meta: { public: true } },
  { path: '/active', component: activeCallsView },
  { path: '/archive', component: archiveCallsView },
  { path: '/employees', component: employeesView, meta: { requireEmployees: true } },
  { path: '/biometrics', component: biometricsView, meta: { requireEmployees: true } },
  { path: '/admin', component: adminView, meta: { requireAdmin: true } },
  { path: '/admin/users', component: usersHierarchyView, meta: { requireUsers: true } },
  { path: '/admin/audit', component: auditLogsView, meta: { requireAdmin: true } },
  { path: '/admin/logs', component: systemLogsView, meta: { requireAdmin: true } },
]

/** Configured Vue Router instance using HTML5 `createWebHistory`. */
export const router = createRouter({
  history: createWebHistory(),
  routes,
})

// Hydrate session state and enforce authentication & role-based route access
router.beforeEach(async (/** @type {any} */ to) => {
  await authStore.init()

  const defaultHome = authStore.role === 'controller' ? '/archive' : '/active'

  if (!to.meta.public && !authStore.isAuthenticated) {
    return '/login'
  }

  if (to.path === '/login' && authStore.isAuthenticated) {
    return defaultHome
  }

  if (authStore.role === 'controller' && to.path === '/active') {
    return '/archive'
  }

  if (to.meta.requireAdmin && !authStore.canAccessAdmin) {
    return defaultHome
  }

  if (to.meta.requireUsers && !authStore.canManageUsers) {
    return defaultHome
  }

  if (to.meta.requireEmployees && !authStore.canViewEmployees) {
    return defaultHome
  }

  return true
})
