// frontend/public/js/components/archiveCallRow.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 table row component (`ArchiveCallRow`, `#tpl-archive-call-row`) for archived/completed calls.
 * Formats timestamps, durations, file sizes, participant identification badges,
 * live processing stage timers, stage telemetry breakdowns, and summary previews.
 */

import { computed, defineComponent } from 'vue'
import { t } from '../i18n/index.js'
import { formatDateTime, formatDurationSeconds, formatElapsedSince, formatFileSize, formatIdentificationBadge, formatStageLabel, formatStageTimings } from '../utils/formatters.js'

/** Archived call table row component bound to `#tpl-archive-call-row`. */
export const archiveCallRow = defineComponent({
  name: 'ArchiveCallRow',
  template: '#tpl-archive-call-row',
  props: {
    call: {
      type: Object,
      required: true,
    },
    nowMs: {
      type: Number,
      required: true,
    },
  },
  emits: ['select'],
  setup(props) {
    const formattedStartTime = computed(() => formatDateTime(props.call.started_at))

    const formattedDuration = computed(() => formatDurationSeconds(props.call.duration_sec))

    const formattedFileSize = computed(() => formatFileSize(props.call.audio_size_bytes))

    const callTypeLabel = computed(() => (props.call.call_type === 'adhoc' ? t('Ad-Hoc Conference') : props.call.call_type === 'conference' ? t('Conference') : t('1-on-1 Call')))

    const mediaResourceLabel = computed(() => {
      if (props.call.call_type === '1on1') return ''
      if (props.call.cms_space_uri) return String(props.call.cms_space_uri).trim()
      const list = Array.isArray(props.call.participants) ? props.call.participants : []
      const bridgePart = list.find((p) => p.channelRole === 'far_end' && p.deviceName)
      return bridgePart?.deviceName || ''
    })

    const participantsSummary = computed(() => {
      const list = Array.isArray(props.call.participants) ? props.call.participants : []
      return list.map((p, index) => ({
        key: p.id || `${p.speakerLabel || 'spk'}_${index}`,
        name: p.displayName || p.sipAor || `${t('Participant')} ${index + 1}`,
        deviceName: p.deviceName || '',
        badge: formatIdentificationBadge(p).text,
      }))
    })

    const currentStageText = computed(() => {
      if (props.call.status === 'queued') {
        return t('Queued for processing')
      }
      return formatStageLabel(props.call.current_stage)
    })

    const liveStageTimer = computed(() => {
      const anchor = props.call.stage_started_at || props.call.ended_at || props.call.started_at
      return formatElapsedSince(anchor, props.nowMs)
    })

    const completedStageTimings = computed(() => formatStageTimings(props.call.stage_timings_ms))

    const previewText = computed(() => {
      const raw = String(props.call.summary_markdown || '').trim()
      if (!raw) return t('No text available')
      return raw.replace(/\s+/g, ' ')
    })

    return {
      formattedStartTime,
      formattedDuration,
      formattedFileSize,
      callTypeLabel,
      mediaResourceLabel,
      participantsSummary,
      currentStageText,
      liveStageTimer,
      completedStageTimings,
      previewText,
    }
  },
})
