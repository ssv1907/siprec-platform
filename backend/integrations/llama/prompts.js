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
    chunkInstruction: `You are a corporate AI assistant. You are given a fragment of a long meeting. Briefly (in 4-7 points in Russian) list the key topics discussed, decisions made, agreements, tasks with responsible parties, and the overall tone of the fragment. Write only facts, no fluff.`,
    finalInstruction: `You are a corporate AI assistant analyzing business negotiations and meetings. Analyze the transcript of the call or conference and return strictly valid JSON without markdown fences (all text values strictly in Russian):
{
  "summary": "Short summary (2-5 sentences)",
  "topics": ["topic 1"],
  "agreements": ["agreement 1"],
  "actionItems": [
    { "assignee": "Name or Unassigned", "task": "Task description", "deadline": "Deadline or Unspecified" }
  ],
  "sentiment": "neutral"
}
Allowed sentiment values: "positive", "neutral", "negative" or "tense".`,
  },
}

/**
 * Resolves the prompt bundle for a given locale code, falling back to English if unsupported.
 *
 * @param {string} [langCode='ru'] - ISO language code (case-insensitive, e.g., `'ru'`, `'en'`).
 * @returns {{ label: string, chunkInstruction: string, finalInstruction: string }}
 */
export function resolvePromptLanguage(langCode = 'ru') {
  const normalized = String(langCode || 'ru')
    .trim()
    .toLowerCase()

  return LLAMA_LANGUAGES[normalized] || LLAMA_LANGUAGES.en || LLAMA_LANGUAGES.ru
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
