// frontend/public/js/components/callDetailsModal.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Vue 3 call details modal component (`CallDetailsModal`, `#tpl-call-details-modal`).
 * Displays call metadata, stage telemetry, LLM summary & protocol items, participant attribution,
 * interactive time-synced transcript utterances, and a center-mixed mono WebAudio player.
 */

import { computed, defineComponent, onUnmounted, ref, watch } from 'vue'
import { apiRequest, getStoredToken } from '../api/client.js'
import { t } from '../i18n/index.js'
import { formatDateTime, formatDurationSeconds, formatFileSize, formatIdentificationBadge, formatStageTimings } from '../utils/formatters.js'

/** Call details & transcript modal component bound to `#tpl-call-details-modal`. */
export const callDetailsModal = defineComponent({
  name: 'CallDetailsModal',
  template: '#tpl-call-details-modal',
  props: {
    callId: {
      type: Number,
      default: null,
    },
  },
  emits: ['close'],
  setup(props) {
    /** @type {{ value: any }} */
    const details = ref(null)
    const loading = ref(false)
    const errorMessage = ref('')
    /** @type {{ value: HTMLAudioElement|null }} */
    const audioPlayerRef = ref(null)
    const currentAudioTime = ref(-1)

    /** @type {AudioContext|null} */
    let audioCtx = null
    /** @type {HTMLAudioElement|null} */
    let connectedPlayerEl = null
    /** @type {ReturnType<typeof setTimeout>|null} */
    let pendingSeekTimer = null

    /** Downmixes stereo `near_end`/`far_end` call recordings to centered mono via WebAudio API. */
    function attachCenterMonoMixer(/** @type {HTMLAudioElement|null} */ playerEl) {
      if (!playerEl || connectedPlayerEl === playerEl) return
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext
      if (!AudioContextCtor) return

      try {
        if (!audioCtx) {
          audioCtx = new AudioContextCtor()
        }
        const source = audioCtx.createMediaElementSource(playerEl)
        const monoMerger = audioCtx.createGain()
        monoMerger.channelCount = 1
        monoMerger.channelCountMode = 'explicit'
        monoMerger.channelInterpretation = 'speakers'

        source.connect(monoMerger)
        monoMerger.connect(audioCtx.destination)
        connectedPlayerEl = playerEl

        playerEl.addEventListener('play', () => {
          if (audioCtx && audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {})
          }
        })
      } catch {
        // Ignore if MediaElementSource was already attached or blocked by browser autoplay policy
      }
    }

    function onAudioTimeUpdate(/** @type {Event} */ event) {
      const el = /** @type {HTMLAudioElement|null} */ (event?.target) || audioPlayerRef.value
      if (el) {
        currentAudioTime.value = Number(el.currentTime) || 0
      }
    }

    watch(
      () => props.callId,
      (newId) => {
        loadDetails(newId)
      },
      { immediate: true },
    )

    watch(audioPlayerRef, (el) => {
      if (el) {
        attachCenterMonoMixer(el)
        el.addEventListener('timeupdate', onAudioTimeUpdate)
        el.addEventListener('seeked', onAudioTimeUpdate)
      }
    })

    /** Fetches full call metadata, participants, and transcript segments from `/api/calls/:id`. */
    async function loadDetails(/** @type {number|null} */ targetId) {
      currentAudioTime.value = -1
      if (!targetId) {
        details.value = null
        errorMessage.value = ''
        return
      }
      loading.value = true
      errorMessage.value = ''
      try {
        details.value = await apiRequest(`/api/calls/${targetId}`)
      } catch (/** @type {any} */ err) {
        errorMessage.value = err.message || t('Failed to load data')
        details.value = null
      } finally {
        loading.value = false
      }
    }

    onUnmounted(() => {
      if (pendingSeekTimer) {
        clearTimeout(pendingSeekTimer)
        pendingSeekTimer = null
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {})
        audioCtx = null
      }
      connectedPlayerEl = null
    })
    const audioSrc = computed(() => {
      if (!props.callId || !details.value?.call?.has_audio) return ''
      const token = getStoredToken()
      if (!token) return ''
      return `/api/calls/${props.callId}/audio?token=${encodeURIComponent(token)}`
    })

    const formattedStartTime = computed(() => formatDateTime(details.value?.call?.started_at))

    const formattedDuration = computed(() => formatDurationSeconds(details.value?.call?.duration_sec))

    const formattedFileSize = computed(() => formatFileSize(details.value?.call?.audio_size_bytes))

    const stageTimingsList = computed(() => formatStageTimings(details.value?.call?.stage_timings_ms))

    const protocolTopics = computed(() => {
      const topics = details.value?.call?.protocol_json?.topics
      return Array.isArray(topics) ? topics : []
    })

    const protocolAgreements = computed(() => {
      const agreements = details.value?.call?.protocol_json?.agreements
      return Array.isArray(agreements) ? agreements : []
    })

    const protocolActionItems = computed(() => {
      const items = details.value?.call?.protocol_json?.actionItems
      return Array.isArray(items) ? items : []
    })

    function formatParticipantSource(/** @type {any} */ participant) {
      return formatIdentificationBadge({
        identificationSrc: participant.identification_src,
        similarityScore: participant.similarity_score,
      }).text
    }

    function formatSpeechSec(/** @type {number|string} */ sec) {
      return formatDurationSeconds(sec)
    }

    /** Returns `true` when the audio playhead is currently inside `[seg.start_sec, seg.end_sec]`. */
    function isSegmentActive(/** @type {any} */ seg) {
      const cur = currentAudioTime.value
      if (cur < 0) return false
      const start = Number(seg.start_sec || 0)
      const end = Number(seg.end_sec || start + 0.5)
      return cur >= start && cur <= end
    }

    function applySeekAndPlay(/** @type {HTMLAudioElement} */ player, /** @type {number} */ targetSec) {
      const safeTarget = Number.isFinite(player.duration) && player.duration > 0 ? Math.min(Math.max(0, targetSec), Math.max(0, player.duration - 0.05)) : Math.max(0, targetSec)
      player.currentTime = safeTarget
      currentAudioTime.value = safeTarget
      player.play().catch(() => {})
    }

    /** Seeks the HTMLAudioElement to `startSec` (waiting for `loadedmetadata` if preload is `none`) and starts playback. */
    function seekAudioTo(/** @type {number|string} */ startSec) {
      const player = audioPlayerRef.value
      const targetSec = Number(startSec)
      if (!player || !Number.isFinite(targetSec) || targetSec < 0) return

      attachCenterMonoMixer(player)

      if (player.readyState >= 1) {
        applySeekAndPlay(player, targetSec)
        return
      }

      if (pendingSeekTimer) {
        clearTimeout(pendingSeekTimer)
        pendingSeekTimer = null
      }

      const onMetadataReady = () => {
        if (pendingSeekTimer) {
          clearTimeout(pendingSeekTimer)
          pendingSeekTimer = null
        }
        applySeekAndPlay(player, targetSec)
      }

      player.addEventListener('loadedmetadata', onMetadataReady, { once: true })
      if (player.preload === 'none') {
        player.preload = 'auto'
        player.load()
      }
      pendingSeekTimer = setTimeout(() => {
        player.removeEventListener('loadedmetadata', onMetadataReady)
        applySeekAndPlay(player, targetSec)
      }, 1500)
    }

    return {
      details,
      loading,
      errorMessage,
      audioPlayerRef,
      audioSrc,
      currentAudioTime,
      formattedStartTime,
      formattedDuration,
      formattedFileSize,
      stageTimingsList,
      protocolTopics,
      protocolAgreements,
      protocolActionItems,
      formatParticipantSource,
      formatSpeechSec,
      isSegmentActive,
      seekAudioTo,
    }
  },
})
