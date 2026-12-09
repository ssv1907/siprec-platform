// backend/integrations/llama/client.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Client for an OpenAI-compatible `llama-server` inference endpoint.
 * Handles UI i18n dictionary batch-translation and Map-Reduce call transcript summarization.
 */

import { config } from '../../core/config.js'
import { postJsonLongRunning } from '../../core/httpClient.js'
import { createLogger } from '../../core/logger.js'
import { buildChunkMapInstruction, buildFinalProtocolInstruction } from './prompts.js'

const log = createLogger('LLAMA')

const LLAMA_DEFAULTS = Object.freeze({
  timeoutMs: 240_000,
  chunkCharLimit: 13_500,
  temperature: 0.15,
  topP: 0.9,
  repeatPenalty: 1.1,
  chunkMaxTokens: 450,
  finalMaxTokens: 750,
})

/** Strips Markdown code fences and extracts the outermost JSON object from LLM output. */
function extractJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start !== -1 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1))
  }
  return JSON.parse(cleaned)
}

/** Splits text into newline-aligned chunks not exceeding `maxChars`. */
function splitTranscriptIntoChunks(text, maxChars) {
  const lines = String(text || '').split('\n')
  const chunks = []
  let current = []
  let currentLen = 0

  for (const line of lines) {
    if (currentLen + line.length + 1 > maxChars && current.length > 0) {
      chunks.push(current.join('\n'))
      current = [line]
      currentLen = line.length
    } else {
      current.push(line)
      currentLen += line.length + 1
    }
  }
  if (current.length > 0) {
    chunks.push(current.join('\n'))
  }
  return chunks
}

/** Scales request timeout between 4 and 30 minutes based on prompt length and token budget. */
function calcDynamicTimeoutMs(promptChars, maxTokens = 750) {
  const baseMs = 120_000
  const inputMs = Number(promptChars || 0) * 35
  const outputMs = Number(maxTokens || 750) * 250
  return Math.min(1_800_000, Math.max(240_000, Math.round(baseMs + inputMs + outputMs)))
}

/** Sends a single chat completion request to `llama-server` with dynamic timeout calculation. */
async function callLlamaChat(instruction, userContent, { maxTokens, enforceJson = false }) {
  const endpoint = `${config.ai.llamaUrl}/v1/chat/completions`
  // Merge system instruction into the user prompt for broader compatibility with local GGUF chat templates
  const combinedPrompt = `${instruction}\n\n---\n\n${userContent}`
  const payload = {
    messages: [{ role: 'user', content: combinedPrompt }],
    temperature: LLAMA_DEFAULTS.temperature,
    top_p: LLAMA_DEFAULTS.topP,
    repeat_penalty: LLAMA_DEFAULTS.repeatPenalty,
    max_tokens: maxTokens,
  }
  if (enforceJson) {
    payload.response_format = { type: 'json_object' }
  }

  const bodyBuffer = Buffer.from(JSON.stringify(payload), 'utf8')

  try {
    const data = await postJsonLongRunning(endpoint, {
      headers: { 'Content-Type': 'application/json' },
      bodyBuffer,
      timeoutMs: calcDynamicTimeoutMs(combinedPrompt.length, maxTokens),
    })
    return String(data?.choices?.at(0)?.message?.content || '').trim()
  } catch (err) {
    throw new Error(`[LLAMA] ${err.message}`)
  }
}

/**
 * Translates a key-value UI localization dictionary from English into a target language in batches of 25 keys.
 * Falls back to the original English string for any key that fails or returns empty.
 *
 * @param {Record<string, string>} englishDict - Source key-value map of English UI strings.
 * @param {Object} target
 * @param {string} target.targetCode - Target locale code (e.g., `'de'`, `'es'`).
 * @param {string} target.targetName - Human-readable language name (e.g., `'German'`).
 * @returns {Promise<Record<string, string>>}
 */
export async function translateUiDictionaryWithLlama(englishDict, { targetCode, targetName }) {
  const entries = Object.entries(englishDict || {})
  /** @type {Record<string, string>} */
  const translated = {}
  const batchSize = 25

  const instruction = [
    `You are a professional software localization engine.`,
    `Translate the JSON values from English into ${targetName} (locale code: ${targetCode}).`,
    `Rules:`,
    `1. Keep all JSON keys strictly identical to the input English keys.`,
    `2. Preserve technical terms: SIPREC, CUCM, BiB, Ad-Hoc, LLM, Whisper, SSE, Active Directory, SIPREC AI.`,
    `3. Preserve placeholders like {id}, {count}, {name} untouched.`,
    `4. Return ONLY valid JSON object mapping exact English keys to ${targetName} strings.`,
  ].join('\n')

  for (let i = 0; i < entries.length; i += batchSize) {
    const batchObj = Object.fromEntries(entries.slice(i, i + batchSize))
    const raw = await callLlamaChat(instruction, JSON.stringify(batchObj, null, 2), {
      maxTokens: 2048,
      enforceJson: true,
    })
    const parsed = extractJsonObject(raw)
    for (const [key, engVal] of Object.entries(batchObj)) {
      const val = parsed && typeof parsed[key] === 'string' ? parsed[key].trim() : ''
      translated[key] = val || engVal
    }
  }

  return translated
}

/**
 * Generates a structured meeting/call summary from a transcript.
 * Uses a Map-Reduce pipeline when the transcript exceeds `chunkCharLimit` (13,500 chars).
 * Degrades gracefully on LLM timeouts or non-JSON output so the transcription job never fails.
 *
 * @param {string} transcriptText - Full call transcript.
 * @param {Object} [options={}]
 * @param {string} [options.contextHint=''] - Optional call metadata (e.g., participants, direction, subject).
 * @param {string} [options.targetLang='ru'] - Output language code for the summary.
 * @returns {Promise<{
 *   summary: string,
 *   topics: string[],
 *   agreements: string[],
 *   actionItems: any[],
 *   sentiment: 'positive'|'neutral'|'negative'|'tense'
 * }>}
 */
export async function summarizeCallTranscript(transcriptText, { contextHint = '', targetLang = 'ru' } = {}) {
  const rawTranscript = String(transcriptText || '').trim()
  if (!rawTranscript) {
    return {
      summary: 'No speech detected in recording.',
      topics: [],
      agreements: [],
      actionItems: [],
      sentiment: 'neutral',
    }
  }

  const chunkInstruction = buildChunkMapInstruction(targetLang)
  const finalInstruction = buildFinalProtocolInstruction(targetLang)

  try {
    let materialForFinalReduce = rawTranscript

    // Map-Reduce phase for transcripts longer than the single-pass context budget
    if (rawTranscript.length > LLAMA_DEFAULTS.chunkCharLimit) {
      const chunks = splitTranscriptIntoChunks(rawTranscript, LLAMA_DEFAULTS.chunkCharLimit)
      log.info(`Long transcript (${rawTranscript.length} chars) split into ${chunks.length} chunks for Map-Reduce summarization (lang=${targetLang})...`)

      const chunkSummaries = []
      for (let i = 0; i < chunks.length; i += 1) {
        const partText = chunks.at(i) || ''
        log.info(`Analyzing chunk ${i + 1}/${chunks.length} (${partText.length} chars)...`)
        const partNote = await callLlamaChat(chunkInstruction, `Part ${i + 1} of ${chunks.length}:\n\n${partText}`, {
          maxTokens: LLAMA_DEFAULTS.chunkMaxTokens,
          enforceJson: false,
        })
        chunkSummaries.push(`=== Part ${i + 1} ===\n${partNote}`)
      }

      materialForFinalReduce = chunkSummaries.join('\n\n')
    }

    const finalUserPrompt = contextHint ? `Call context: ${contextHint}\n\nConversation transcript:\n${materialForFinalReduce}` : `Conversation transcript:\n${materialForFinalReduce}`

    const content = await callLlamaChat(finalInstruction, finalUserPrompt, {
      maxTokens: LLAMA_DEFAULTS.finalMaxTokens,
      enforceJson: true,
    })

    try {
      const parsed = extractJsonObject(content)
      return {
        summary: String(parsed.summary || '').trim() || 'Summary was not generated.',
        topics: Array.isArray(parsed.topics) ? parsed.topics.map(String) : [],
        agreements: Array.isArray(parsed.agreements) ? parsed.agreements.map(String) : [],
        actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems : [],
        sentiment: ['positive', 'neutral', 'negative', 'tense'].includes(parsed.sentiment) ? parsed.sentiment : 'neutral',
      }
    } catch (parseErr) {
      log.warn('LLM returned non-strict JSON, saving raw response as summary:', parseErr.message)
      return {
        summary: content || 'Summary was not generated.',
        topics: [],
        agreements: [],
        actionItems: [],
        sentiment: 'neutral',
      }
    }
  } catch (llmErr) {
    // Graceful degradation: preserve the raw transcript even if LLM inference fails
    log.warn(`LLM summary generation failed/timed out, keeping transcript without failing job: ${llmErr.message}`)
    return {
      summary: 'AI summary was not generated (LLM timeout). Full transcript is available below.',
      topics: [],
      agreements: [],
      actionItems: [],
      sentiment: 'neutral',
    }
  }
}
