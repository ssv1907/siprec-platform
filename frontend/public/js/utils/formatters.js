// frontend/public/js/utils/formatters.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

import { onMounted, onUnmounted, ref } from 'vue'
import { t } from '../i18n/index.js'

export function useDynamicPageLimit({ reservedPx = 380, rowHeightPx = 48, minRows = 5, maxRows = 100, onLimitChange = null } = {}) {
  const computeLimit = () => {
    const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 900
    const effectiveReservedPx = Math.max(120, reservedPx - 54)
    const raw = Math.floor((viewportHeight - effectiveReservedPx) / rowHeightPx)
    return Math.max(minRows, Math.min(maxRows, raw))
  }

  const limit = ref(computeLimit())
  let resizeTimer = null

  function handleResize() {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      const next = computeLimit()
      if (next !== limit.value) {
        limit.value = next
        if (typeof onLimitChange === "function") {
          onLimitChange(next)
        }
      }
    }, 150)
  }

  onMounted(() => {
    window.addEventListener("resize", handleResize)
  })

  onUnmounted(() => {
    window.removeEventListener("resize", handleResize)
    if (resizeTimer) clearTimeout(resizeTimer)
  })

  return limit
}

const STAGE_LABELS = Object.freeze({
  diarization: 'Sherpa-ONNX: diarization & silence removal',
  biometrics: 'Biometrics: speaker voice recognition',
  asr: 'Whisper: speech transcription',
  llm_summary: 'Gemma-2: protocol generation',
  archive: 'Audio archiving',
  done: 'Completed',
})

const IDENTIFICATION_LABELS = Object.freeze({
  siprec_xml: 'CUCM SIPREC',
  cms_api: 'CMS Conference',
  biometrics: 'Voice (biometrics)',
  manual: 'Manual',
  unknown: 'Unidentified',
})

export function formatDurationSeconds(totalSeconds) {
  const safeSec = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const hours = Math.floor(safeSec / 3600)
  const minutes = Math.floor((safeSec % 3600) / 60)
  const seconds = safeSec % 60

  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

export function formatElapsedSince(isoDateString, nowMs = Date.now()) {
  if (!isoDateString) return '00:00'
  const startMs = new Date(isoDateString).getTime()
  if (Number.isNaN(startMs)) return '00:00'
  const elapsedSec = Math.max(0, (nowMs - startMs) / 1000)
  return formatDurationSeconds(elapsedSec)
}

export function formatDateTime(isoDateString) {
  if (!isoDateString) return '—'
  const date = new Date(isoDateString)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(undefined, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function formatFileSize(bytes) {
  const num = Number(bytes)
  if (!Number.isFinite(num) || num <= 0) return '—'
  if (num < 1024) return `${num} ${t('B')}`
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} ${t('KB')}`
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} ${t('MB')}`
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} ${t('GB')}`
}

export function formatStageLabel(stageKey) {
  const base = STAGE_LABELS[stageKey] || stageKey || 'Waiting in queue'
  return t(base)
}

export function formatStageTimings(timingsObj) {
  if (!timingsObj || typeof timingsObj !== 'object') return []
  const items = []
  if (typeof timingsObj.diarization === 'number') {
    items.push({ key: 'diarization', label: t('VAD/Diarization'), sec: (timingsObj.diarization / 1000).toFixed(1) })
  }
  if (typeof timingsObj.biometrics === 'number') {
    items.push({ key: 'biometrics', label: t('Biometrics'), sec: (timingsObj.biometrics / 1000).toFixed(1) })
  }
  if (typeof timingsObj.asr === 'number') {
    const isExternalGpu = timingsObj.asr_provider === 'external_gpu'
    items.push({
      key: 'asr',
      label: isExternalGpu ? 'GPU Whisper' : 'Whisper',
      sec: (timingsObj.asr / 1000).toFixed(1),
      provider: isExternalGpu ? 'external_gpu' : 'local_whisper',
    })
  }
  if (typeof timingsObj.llm_summary === 'number') {
    items.push({ key: 'llm_summary', label: 'Gemma-2', sec: (timingsObj.llm_summary / 1000).toFixed(1) })
  }
  return items
}

export function formatIdentificationBadge(participant) {
  if (!participant) {
    return { text: t('Unidentified'), confidenceText: '' }
  }
  const rawBase = IDENTIFICATION_LABELS[participant.identificationSrc] || participant.identificationSrc || 'Unidentified'
  const baseLabel = t(rawBase)
  const score = Number(participant.similarityScore)
  const confidenceText = Number.isFinite(score) && score > 0 ? ` (${Math.round(score * 100)}%)` : ''
  return {
    text: `${baseLabel}${confidenceText}`,
    confidenceText,
  }
}
