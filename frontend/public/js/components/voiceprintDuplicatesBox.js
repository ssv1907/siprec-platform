// frontend/public/js/components/voiceprintDuplicatesBox.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 voiceprint collision alert box (`VoiceprintDuplicatesBox`, `#tpl-voiceprint-duplicates-box`).
 * Fetches cosine-similar voiceprint pairs from `/api/employees/duplicates` and lets administrators
 * merge duplicate profiles into a single employee record (`POST /api/employees/merge`).
 */

import { defineComponent, onMounted, ref } from 'vue'
import { apiRequest } from '../api/client.js'
import { t } from '../i18n/index.js'

/** Voiceprint duplicate pairs review & merge card bound to `#tpl-voiceprint-duplicates-box`. */
export const voiceprintDuplicatesBox = defineComponent({
  name: 'VoiceprintDuplicatesBox',
  template: '#tpl-voiceprint-duplicates-box',
  emits: ['merged', 'error', 'success', 'count-changed'],
  setup(_props, { emit }) {
    /** @type {{ value: any[] }} */
    const duplicates = ref([])
    const loading = ref(false)
    const mergingPairKey = ref('')

    /** Fetches potential cosine-similar voiceprint pairs and notifies parent of the active count. */
    async function loadDuplicates() {
      loading.value = true
      try {
        const res = await apiRequest('/api/employees/duplicates')
        duplicates.value = Array.isArray(res.duplicates) ? res.duplicates : []
        emit('count-changed', duplicates.value.length)
      } catch (/** @type {any} */ err) {
        emit('error', err.message || t('Failed to load data'))
      } finally {
        loading.value = false
      }
    }

    /** Merges `sourceId` voiceprint and call history into `targetId`. */
    async function mergeDuplicatePair(/** @type {{ sourceId: number|string, targetId: number|string }} */ { sourceId, targetId }) {
      mergingPairKey.value = `${sourceId}-${targetId}`
      try {
        const res = await apiRequest('/api/employees/merge', {
          method: 'POST',
          body: JSON.stringify({ sourceEmployeeId: sourceId, targetEmployeeId: targetId }),
        })
        emit('success', `${t('Profiles merged into')} «${res.targetFullName}» (${t('transferred records:')} ${res.affectedCalls}).`)
        await loadDuplicates()
        emit('merged')
      } catch (/** @type {any} */ err) {
        emit('error', err.message || t('Operation failed'))
      } finally {
        mergingPairKey.value = ''
      }
    }

    onMounted(loadDuplicates)

    return {
      duplicates,
      loading,
      mergingPairKey,
      loadDuplicates,
      mergeDuplicatePair,
    }
  },
})
