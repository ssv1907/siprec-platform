// backend/integrations/llama/prompts.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Prompt templates and language resolution helpers for Map-Reduce call summarization.
 */

/**
 * Localized system prompt pairs (`chunkInstruction` for Map phase, `finalInstruction` for Reduce JSON output).
 * @type {Record<string, { label: string, chunkInstruction: string, finalInstruction: string }>}
 */
export const LLAMA_LANGUAGES = {
  en: {
    label: 'English',
    chunkInstruction: `You are a corporate AI meeting assistant. Summarize this transcript segment in 4-7 concise bullet points in English: key topics discussed, decisions made, agreements, action items with owners, and overall tone. Facts only, no fluff.`,
    finalInstruction: `You are a corporate AI meeting analyst. Analyze the call or conference transcript and return strictly valid JSON without markdown fences (all text values strictly in English):
{
  "summary": "Concise summary (2-5 sentences)",
  "topics": ["topic 1"],
  "agreements": ["agreement 1"],
  "actionItems": [
    { "assignee": "Speaker name or Unassigned", "task": "Task description", "deadline": "Deadline or Unspecified" }
  ],
  "sentiment": "neutral"
}
Allowed sentiment values: "positive", "neutral", "negative", or "tense".`,
  },

  ru: {
    label: 'Russian',
    chunkInstruction: `Ты корпоративный AI-ассистент. Тебе дан фрагмент разговора или совещания. Кратко (4–7 пунктов, строго на русском языке) перечисли ключевые темы, принятые решения, договорённости, задачи с ответственными и общий тон. Только факты, без воды.`,
    finalInstruction: `Ты корпоративный AI-ассистент для анализа деловых звонков и совещаний. Проанализируй расшифровку и верни строго валидный JSON без markdown-обёртки. Все текстовые значения пиши строго на русском языке (даже если имена спикеров указаны латиницей):
{
  "summary": "Краткое резюме (2–5 предложений на русском)",
  "topics": ["тема 1"],
  "agreements": ["договорённость 1"],
  "actionItems": [
    { "assignee": "Имя ответственного или Не назначен", "task": "Описание задачи", "deadline": "Срок или Не указан" }
  ],
  "sentiment": "neutral"
}
Ключи JSON не переводи. Допустимые значения sentiment: "positive", "neutral", "negative" или "tense".`,
  },
}

const LANGUAGE_ALIASES = {
  ru: 'ru',
  rus: 'ru',
  russian: 'ru',
  'ru-ru': 'ru',
  en: 'en',
  eng: 'en',
  english: 'en',
  'en-us': 'en',
  'en-gb': 'en',
}

/**
 * Resolves the prompt bundle for a given locale code or Whisper language name,
 * falling back to English if unsupported.
 *
 * @param {string} [langCode='ru'] - ISO code or language name (e.g., `'ru'`, `'russian'`, `'en'`).
 * @returns {{ label: string, chunkInstruction: string, finalInstruction: string }}
 */
export function resolvePromptLanguage(langCode = 'ru') {
  const normalized = String(langCode || 'ru')
    .trim()
    .toLowerCase()
  const canonical = LANGUAGE_ALIASES[normalized] || normalized

  return LLAMA_LANGUAGES[canonical] || LLAMA_LANGUAGES.en || LLAMA_LANGUAGES.ru
}

/**
 * Returns the Map-phase summarization prompt for long transcripts.
 *
 * @param {string} [targetLang='ru'] - Target language code.
 * @returns {string}
 */
export function buildChunkMapInstruction(targetLang = 'ru') {
  return resolvePromptLanguage(targetLang).chunkInstruction
}

/**
 * Returns the Reduce-phase prompt instructing the LLM to output the final JSON protocol.
 *
 * @param {string} [targetLang='ru'] - Target language code.
 * @returns {string}
 */
export function buildFinalProtocolInstruction(targetLang = 'ru') {
  return resolvePromptLanguage(targetLang).finalInstruction
}
