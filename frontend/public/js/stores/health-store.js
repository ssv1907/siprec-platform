// frontend/public/js/stores/health-store.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

import { reactive } from 'vue'
import { apiRequest } from '../api/client.js'
import { authStore } from './auth-store.js'

export const healthStore = reactive({
  services: {
    db: 'unknown',
    siprec: 'unknown',
    whisper: 'unknown',
    llama: 'unknown',
  },
  details: {
    db: '',
    siprec: '',
    whisper: '',
    llama: '',
  },
  queuePending: 0,
  activeCalls: 0,
  timerId: null,
  eventSource: null,
  sseDebounceId: null,

  async refresh() {
    try {
      const data = await apiRequest('/api/health/detailed')
      if (data?.services) {
        Object.assign(this.services, data.services)
      }
      if (data?.details) {
        Object.assign(this.details, data.details)
      }
      this.queuePending = Number(data?.queuePending || 0)
      this.activeCalls = Number(data?.activeCalls || 0)
    } catch {
      this.services.db = 'down'
      this.services.siprec = 'down'
      this.services.whisper = 'down'
      this.services.llama = 'down'
    }
  },

  scheduleRefreshFromSse() {
    if (this.sseDebounceId !== null) return
    this.sseDebounceId = window.setTimeout(() => {
      this.sseDebounceId = null
      this.refresh()
    }, 250)
  },

  startStream() {
    this.stopStream()
    const token = authStore?.token || window.localStorage?.getItem('token') || ''
    if (!token) return

    const streamUrl = `/api/calls/stream?token=${encodeURIComponent(token)}`
    const es = new window.EventSource(streamUrl)
    es.addEventListener('call_state_changed', () => {
      this.scheduleRefreshFromSse()
    })
    this.eventSource = es
  },

  stopStream() {
    if (this.sseDebounceId !== null) {
      window.clearTimeout(this.sseDebounceId)
      this.sseDebounceId = null
    }
    if (this.eventSource) {
      this.eventSource.close()
      this.eventSource = null
    }
  },

  startPolling(intervalMs = 15000) {
    this.stopPolling()
    this.refresh()
    this.startStream()
    this.timerId = window.setInterval(() => this.refresh(), intervalMs)
  },

  stopPolling() {
    this.stopStream()
    if (this.timerId !== null) {
      window.clearInterval(this.timerId)
      this.timerId = null
    }
  },
})
