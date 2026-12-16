// frontend/public/js/stores/auth-store.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

import { computed, reactive } from 'vue'
import { apiRequest, getStoredToken, setStoredToken } from '../api/client.js'

const state = reactive({
  token: getStoredToken(),
  user: null,
  initialized: false,
})

export const authStore = {
  state,

  get isAuthenticated() {
    return Boolean(state.token && state.user)
  },

  get user() {
    return state.user
  },

  get role() {
    return state.user?.role || null
  },

  get canViewEmployees() {
    return state.user?.role === 'admin' || state.user?.role === 'supervisor'
  },

  get canManageUsers() {
    return state.user?.role === 'admin' || state.user?.role === 'supervisor'
  },

  get canAssignDevices() {
    return state.user?.role === 'admin' || state.user?.role === 'supervisor'
  },

  get canManageBiometrics() {
    return state.user?.role === 'admin'
  },

  get canAccessAdmin() {
    return state.user?.role === 'admin'
  },

  async init() {
    if (state.initialized) return
    if (!state.token) {
      state.initialized = true
      return
    }
    try {
      const data = await apiRequest('/api/auth/me')
      state.user = data.user
    } catch {
      state.token = ''
      state.user = null
      setStoredToken('')
    } finally {
      state.initialized = true
    }
  },

  async login(loginName, password) {
    const data = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ login: loginName, password }),
    })
    state.token = data.token
    state.user = data.user
    setStoredToken(data.token)
  },

  logout() {
    state.token = ''
    state.user = null
    setStoredToken('')
  },
}

export const useAuth = () => computed(() => authStore).value
