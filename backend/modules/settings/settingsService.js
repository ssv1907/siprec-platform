// backend/modules/settings/settingsService.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Runtime AI configuration service (with 5-second in-memory caching),
 * local Whisper/GGUF model file discovery, and LLM-powered custom UI locale generation.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { logAudit } from '../../core/audit.js'
import { createLogger } from '../../core/logger.js'
import { translateUiDictionaryWithLlama } from '../../integrations/llama/client.js'
import { LLAMA_LANGUAGES } from '../../integrations/llama/prompts.js'
import { selectPlatformSetting, upsertPlatformSetting } from './platformSettingsQueries.js'

const log = createLogger('AI-SETTINGS')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const I18N_DIR = path.resolve(__dirname, '../../../frontend/public/js/i18n')

const AI_SETTINGS_KEY = 'ai_runtime'
const CUSTOM_UI_LOCALES_KEY = 'custom_ui_locales'
const CACHE_TTL_MS = 5000

const WHISPER_MODELS_DIR = process.env.WHISPER_MODELS_DIR || '/opt/ai-models/whisper'
const LLM_MODELS_DIR = process.env.LLM_MODELS_DIR || '/opt/ai-models/llm'

const ALLOWED_EXTERNAL_ASR_MODES = ['off', 'rules', 'always']
const ALLOWED_CALL_TYPES = ['1on1', 'adhoc', 'conference']

const DEFAULT_AI_SETTINGS = Object.freeze({
  biometricsEnabled: true,
  whisperModel: path.basename(process.env.WHISPER_MODEL_PATH || 'ggml-large-v3-turbo-q8_0.bin'),
  llmEnabled: true,
  llmModel: path.basename(process.env.LLAMA_MODEL_PATH || 'gemma-2-9b-it-Q4_K_M.gguf'),
  translationEnabled: false,
  translationTargetLang: 'ru',
  externalAsrEnabled: false,
  externalAsrMode: 'off',
  externalAsrMinDurationSec: 300,
  externalAsrQueueThreshold: 10,
  externalAsrCallTypes: ['1on1', 'adhoc', 'conference'],
})

/** @type {any} */
let cachedSettings = null
let cachedAtMs = 0

function normalizeNonNegativeInt(val, fallback) {
  const num = Number(val)
  if (!Number.isFinite(num) || num < 0) return fallback
  return Math.floor(num)
}

/** Sanitizes and merges partial or raw DB settings against `DEFAULT_AI_SETTINGS`. */
function normalizeAiSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const langCode = String(src.translationTargetLang || 'ru')
    .trim()
    .toLowerCase()

  let mode = String(src.externalAsrMode || '')
    .trim()
    .toLowerCase()
  if (!ALLOWED_EXTERNAL_ASR_MODES.includes(mode)) {
    mode = src.externalAsrEnabled ? 'rules' : 'off'
  }

  const rawTypes = Array.isArray(src.externalAsrCallTypes) ? src.externalAsrCallTypes.map((t) => String(t).trim()).filter((t) => ALLOWED_CALL_TYPES.includes(t)) : DEFAULT_AI_SETTINGS.externalAsrCallTypes

  return {
    biometricsEnabled: src.biometricsEnabled !== undefined ? Boolean(src.biometricsEnabled) : DEFAULT_AI_SETTINGS.biometricsEnabled,
    whisperModel: String(src.whisperModel || DEFAULT_AI_SETTINGS.whisperModel).trim(),
    llmEnabled: src.llmEnabled !== undefined ? Boolean(src.llmEnabled) : DEFAULT_AI_SETTINGS.llmEnabled,
    llmModel: String(src.llmModel || DEFAULT_AI_SETTINGS.llmModel).trim(),
    translationEnabled: src.translationEnabled !== undefined ? Boolean(src.translationEnabled) : DEFAULT_AI_SETTINGS.translationEnabled,
    translationTargetLang: LLAMA_LANGUAGES[langCode] ? langCode : 'ru',
    externalAsrMode: mode,
    externalAsrEnabled: mode !== 'off',
    externalAsrMinDurationSec: normalizeNonNegativeInt(src.externalAsrMinDurationSec, DEFAULT_AI_SETTINGS.externalAsrMinDurationSec),
    externalAsrQueueThreshold: normalizeNonNegativeInt(src.externalAsrQueueThreshold, DEFAULT_AI_SETTINGS.externalAsrQueueThreshold),
    externalAsrCallTypes: rawTypes.length > 0 ? Array.from(new Set(rawTypes)) : ['1on1', 'adhoc', 'conference'],
  }
}

/**
 * Returns normalized AI runtime settings, serving from a 5-second in-memory cache unless `forceRefresh` is true.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.forceRefresh=false] - Bypass cache and read directly from PostgreSQL.
 * @returns {Promise<ReturnType<typeof normalizeAiSettings>>}
 */
export async function getAiRuntimeSettings({ forceRefresh = false } = {}) {
  const now = Date.now()
  if (!forceRefresh && cachedSettings && CACHE_TTL_MS > now - cachedAtMs) {
    return cachedSettings
  }

  try {
    const raw = await selectPlatformSetting(AI_SETTINGS_KEY)
    cachedSettings = normalizeAiSettings(raw)
    cachedAtMs = now
  } catch (err) {
    log.warn('Failed to read AI settings from DB, using cached/defaults:', err.message)
    if (!cachedSettings) {
      cachedSettings = normalizeAiSettings(null)
    }
  }

  return cachedSettings
}

/**
 * Convenience helper returning whether voice biometrics identification/enrollment is currently enabled.
 *
 * @returns {Promise<boolean>}
 */
export async function isBiometricsEnabled() {
  const settings = await getAiRuntimeSettings()
  return settings.biometricsEnabled
}

/** Scans a directory for model files matching `extensions` and returns sorted metadata with MB sizes. */
async function listModelFiles(dirPath, extensions) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    /** @type {Array<{ fileName: string, fullPath: string, sizeMb: number|null }>} */
    const result = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (!extensions.includes(ext)) continue
      const fullPath = path.join(dirPath, entry.name)
      const stat = await fs.stat(fullPath).catch(() => null)
      result.push({
        fileName: entry.name,
        fullPath,
        sizeMb: stat ? Math.round(stat.size / (1024 * 1024)) : null,
      })
    }
    return result.sort((a, b) => a.fileName.localeCompare(b.fileName))
  } catch {
    return []
  }
}

/**
 * Discovers installed Whisper (`.bin`) and Llama (`.gguf`) model files on disk
 * alongside supported summarization languages.
 *
 * @returns {Promise<{
 *   whisperModels: Array<{ fileName: string, fullPath: string, sizeMb: number|null }>,
 *   llmModels: Array<{ fileName: string, fullPath: string, sizeMb: number|null }>,
 *   supportedLanguages: Array<{ code: string, label: string }>
 * }>}
 */
export async function getAvailableAiModels() {
  const [whisperModels, llmModels] = await Promise.all([listModelFiles(WHISPER_MODELS_DIR, ['.bin']), listModelFiles(LLM_MODELS_DIR, ['.gguf'])])
  const supportedLanguages = Object.entries(LLAMA_LANGUAGES).map(([code, item]) => ({
    code,
    label: item.label,
  }))
  return { whisperModels, llmModels, supportedLanguages }
}

/**
 * Merges `patch` into the current AI runtime settings, persists to `platform_settings`,
 * updates the in-memory cache, and records a before/after audit diff.
 *
 * @param {Object} patch - Partial settings object to merge.
 * @param {{ id?: string|number|null, username?: string|null }|null} [actorUser=null] - Authenticated admin user.
 * @returns {Promise<ReturnType<typeof normalizeAiSettings>>}
 */
export async function updateAiRuntimeSettings(patch, actorUser = null) {
  const current = await getAiRuntimeSettings({ forceRefresh: true })
  const next = normalizeAiSettings({ ...current, ...patch })

  await upsertPlatformSetting(AI_SETTINGS_KEY, next, actorUser?.id ?? null)
  cachedSettings = next
  cachedAtMs = Date.now()

  await logAudit({
    userId: actorUser?.id || null,
    username: actorUser?.username || 'system',
    action: 'settings.ai_updated',
    targetType: 'platform_settings',
    targetId: AI_SETTINGS_KEY,
    details: { before: current, after: next },
  })

  log.info(`AI settings updated (${actorUser?.username || 'system'}): biometrics=${next.biometricsEnabled}, whisper=${next.whisperModel}, externalAsr=${next.externalAsrMode}, llm=${next.llmEnabled ? next.llmModel : 'OFF'}`)
  return next
}

/**
 * Fetches all custom LLM-translated UI locale dictionaries stored in `platform_settings`.
 *
 * @returns {Promise<Array<{ code: string, label: string, name: string, dictionary: Record<string, string> }>>}
 */
export async function getCustomUiLocales() {
  const raw = await selectPlatformSetting(CUSTOM_UI_LOCALES_KEY)
  return Array.isArray(raw) ? raw : []
}

/**
 * Translates `frontend/public/js/i18n/en.json` into a target language using Llama
 * and upserts the resulting locale bundle into `platform_settings`.
 *
 * @param {Object} params
 * @param {string} params.code - Locale code (`2..10` lowercase alphanumeric/hyphen chars, e.g., `'de'`, `'pt-br'`).
 * @param {string} [params.label] - Short uppercase badge label (defaults to `code.toUpperCase()`, max 6 chars).
 * @param {string} params.name - Human-readable target language name passed to the LLM (e.g., `'Deutsch'`).
 * @param {{ id?: string|number|null, username?: string|null }|null} [actorUser=null] - Authenticated admin user.
 * @returns {Promise<{ locale: Object, locales: Object[] }>}
 */
export async function generateCustomUiLocale({ code, label, name }, actorUser = null) {
  const cleanCode = String(code || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
  const cleanName = String(name || '').trim()
  const cleanLabel = String(label || cleanCode.toUpperCase())
    .trim()
    .toUpperCase()
    .slice(0, 6)

  if (!cleanCode || cleanCode.length < 2 || cleanCode.length > 10) {
    /** @type {Error & { statusCode?: number }} */
    const err = new Error('Invalid language code (expected 2-10 lowercase letters, e.g. de, zh, pt-br).')
    err.statusCode = 400
    throw err
  }
  if (!cleanName) {
    /** @type {Error & { statusCode?: number }} */
    const err = new Error('Language display name is required (e.g. Deutsch).')
    err.statusCode = 400
    throw err
  }

  const enDictPath = path.join(I18N_DIR, 'en.json')
  const enDict = JSON.parse(await fs.readFile(enDictPath, 'utf8'))
  const translatedDict = cleanCode === 'en' ? enDict : await translateUiDictionaryWithLlama(enDict, { targetCode: cleanCode, targetName: cleanName })

  const currentList = await getCustomUiLocales()
  const entry = { code: cleanCode, label: cleanLabel, name: cleanName, dictionary: translatedDict }
  const existingIdx = currentList.findIndex((item) => item && item.code === cleanCode)
  if (existingIdx >= 0) {
    currentList[existingIdx] = entry
  } else {
    currentList.push(entry)
  }

  await upsertPlatformSetting(CUSTOM_UI_LOCALES_KEY, currentList, actorUser?.id ?? null)

  await logAudit({
    userId: actorUser?.id || null,
    username: actorUser?.username || 'system',
    action: 'settings.ui_locale_generated',
    targetType: 'platform_settings',
    targetId: cleanCode,
    details: { code: cleanCode, label: cleanLabel, name: cleanName },
  })

  log.info(`Generated custom UI locale "${cleanCode}" (${cleanName}) by ${actorUser?.username || 'system'}`)
  return { locale: entry, locales: currentList }
}
