// frontend/public/js/components/autoEnrollmentPanel.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 settings panel component (`AutoEnrollmentPanel`, `#tpl-auto-enrollment-panel`)
 * for configuring automated CUCM 15 Rolling Enrollment (enabling/disabling auto mode, selecting
 * the CUCM Recording Profile and media source, and setting concurrent enrollment slot limits).
 */

import { defineComponent, onMounted, ref } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'

/** Auto-enrollment configuration card component bound to `#tpl-auto-enrollment-panel`. */
export const autoEnrollmentPanel = defineComponent({
  name: 'AutoEnrollmentPanel',
  template: '#tpl-auto-enrollment-panel',
  props: {
    selectedProfileUuid: {
      type: String,
      default: '',
    },
    selectedMediaSource: {
      type: Number,
      default: 2,
    },
  },
  emits: ['update:selectedProfileUuid', 'update:selectedMediaSource', 'updated', 'error', 'success'],
  setup(props, { emit }) {
    /** @type {{ value: Array<{ uuid: string, name: string }> }} */
    const recordingProfiles = ref([])
    const saving = ref(false)
    const settings = ref({
      autoEnabled: false,
      recordingProfileUuid: '',
      recordingMediaSource: 2,
      maxConcurrent: 3,
      activeEnrollingCount: 0,
    })

    /** Loads CUCM recording profiles and saved auto-enrollment parameters from the backend. */
    async function loadSettings() {
      try {
        const [profilesRes, settingsRes] = await Promise.all([apiRequest('/api/cucm/recording-profiles'), apiRequest('/api/employees/auto-enrollment')])
        recordingProfiles.value = Array.isArray(profilesRes.profiles) ? profilesRes.profiles : []
        settings.value = {
          autoEnabled: Boolean(settingsRes.autoEnabled),
          recordingProfileUuid: settingsRes.recordingProfileUuid || '',
          recordingMediaSource: Number(settingsRes.recordingMediaSource || 2),
          maxConcurrent: Number(settingsRes.maxConcurrent || 3),
          activeEnrollingCount: Number(settingsRes.activeEnrollingCount || 0),
        }
        emit('update:selectedMediaSource', settings.value.recordingMediaSource)

        if (settings.value.recordingProfileUuid) {
          emit('update:selectedProfileUuid', settings.value.recordingProfileUuid)
        } else if (recordingProfiles.value.length > 0 && !props.selectedProfileUuid) {
          emit('update:selectedProfileUuid', recordingProfiles.value.at(0)?.uuid || '')
        }
      } catch (/** @type {any} */ err) {
        emit('error', err.message || t('Failed to load data'))
      }
    }

    /** Persists updated auto-enrollment settings and notifies the parent view if new slots started. */
    async function saveSettings() {
      saving.value = true
      try {
        const payload = {
          autoEnabled: settings.value.autoEnabled,
          recordingProfileUuid: props.selectedProfileUuid,
          recordingMediaSource: Number(props.selectedMediaSource) || 2,
          maxConcurrent: settings.value.maxConcurrent,
          targetDepartments: [],
        }
        const res = await apiRequest('/api/employees/auto-enrollment', {
          method: 'PUT',
          body: JSON.stringify(payload),
        })
        settings.value.activeEnrollingCount = Number(res.activeEnrollingCount || 0)
        emit('success', res.startedNow > 0 ? `${t('Settings saved. Auto-enrollment started for')} ${res.startedNow} ${t('employees.')}` : t('Saved successfully'))
        emit('updated')
      } catch (/** @type {any} */ err) {
        emit('error', err.message || t('Operation failed'))
      } finally {
        saving.value = false
      }
    }

    onMounted(loadSettings)

    return {
      settings,
      recordingProfiles,
      saving,
      loadSettings,
      saveSettings,
    }
  },
})
