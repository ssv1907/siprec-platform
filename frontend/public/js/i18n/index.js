// frontend/public/js/i18n/index.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

import { reactive, ref } from 'vue'
import { getStoredToken } from '../api/client.js'

export const SUPPORTED_UI_LOCALES = ref([
  { code: 'en', label: 'EN', name: 'English' },
  { code: 'ru', label: 'RU', name: 'Русский' },
  { code: 'es', label: 'ES', name: 'Español' },
])

const STORAGE_KEY = 'siprec_ai_locale'
const loadedDictionaries = new Map([['en', {}]])

export const i18nState = reactive({
  locale: localStorage.getItem(STORAGE_KEY) || 'en',
  version: 0,
})

export async function refreshSupportedLocales() {
  try {
    const token = getStoredToken()
    const resp = await fetch('/api/settings/ui-locales', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-cache',
    })
    if (resp.ok) {
      const data = await resp.json()
      if (Array.isArray(data.locales) && data.locales.length > 0) {
        const baseCodes = new Set(['en', 'ru', 'es'])
        const custom = data.locales.filter((item) => item && typeof item.code === 'string' && !baseCodes.has(item.code))
        SUPPORTED_UI_LOCALES.value = [{ code: 'en', label: 'EN', name: 'English' }, { code: 'ru', label: 'RU', name: 'Русский' }, { code: 'es', label: 'ES', name: 'Español' }, ...custom]
        for (const item of custom) {
          if (item.dictionary && typeof item.dictionary === 'object') {
            loadedDictionaries.set(item.code, item.dictionary)
          }
        }
        i18nState.version += 1
      }
    }
  } catch {
    // Keep built-in EN / RU / ES list
  }
}

async function ensureDictionaryLoaded(localeCode) {
  if (localeCode === 'en' || loadedDictionaries.has(localeCode)) return
  try {
    const resp = await fetch(`/js/i18n/${encodeURIComponent(localeCode)}.json`, { cache: 'no-cache' })
    if (resp.ok) {
      const json = await resp.json()
      loadedDictionaries.set(localeCode, json && typeof json === 'object' ? json : {})
    } else {
      await refreshSupportedLocales()
    }
  } catch {
    loadedDictionaries.set(localeCode, {})
  }
}

export async function setUiLocale(localeCode) {
  const normalized = String(localeCode || 'en')
    .trim()
    .toLowerCase()
  await ensureDictionaryLoaded(normalized)
  i18nState.locale = normalized
  i18nState.version += 1
  localStorage.setItem(STORAGE_KEY, normalized)
  document.documentElement.lang = normalized
}

export function t(englishText) {
  void i18nState.version
  if (i18nState.locale === 'en') return englishText
  const dict = loadedDictionaries.get(i18nState.locale)
  return (dict && dict[englishText]) || englishText
}

document.documentElement.lang = i18nState.locale
refreshSupportedLocales().then(() => {
  if (i18nState.locale !== 'en') {
    ensureDictionaryLoaded(i18nState.locale).then(() => {
      i18nState.version += 1
    })
  }
})
