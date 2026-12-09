// backend/integrations/whisper-client.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Client for a local `whisper.cpp` HTTP inference server (`/inference`).
 * Uploads 16kHz WAV files as `multipart/form-data`, parses `verbose_json` segments,
 * and filters out common Whisper silence/subtitle hallucinations.
 */

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from '../core/config.js'
import { postJsonLongRunning } from '../core/httpClient.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('WHISPER')
const DEFAULT_WHISPER_TIMEOUT_MS = 7_200_000

const HALLUCINATION_PATTERNS = [/subtitles\s+(created|made|prepared|adjusted)/i, /dimatorzok/i, /continuation\s+follows/i, /thank\s+you\s+for\s+(watching|attention)/i, /subscribe\s+to\s+the\s+channel/i, /subtitle\s+editor/i, /corrector\s+[a-z]/i, /thank\s+you\s+for\s+watching/i]

/**
 * Detects whether a transcription segment is likely a Whisper hallucination or non-speech artifact.
 * Rejects segments with `no_speech_prob > 0.65`, strings shorter than 2 chars, or known subtitle boilerplate.
 *
 * @param {string} text - Transcribed segment text.
 * @param {number|null} [noSpeechProb] - Model-reported probability (`0..1`) that the segment contains no speech.
 * @returns {boolean}
 */
export function isHallucinationSegment(text, noSpeechProb) {
  if (typeof noSpeechProb === 'number' && Number.isFinite(noSpeechProb) && noSpeechProb > 0.65) {
    return true
  }
  const normalized = String(text || '').trim()
  if (!normalized || normalized.length < 2) {
    return true
  }
  return HALLUCINATION_PATTERNS.some((rx) => rx.test(normalized))
}

/** Builds a `multipart/form-data` binary payload containing form fields and the raw WAV file buffer. */
function buildMultipartWavPayload(wavBuffer, fileName, fields) {
  const boundary = `----SiprecAiWhisperBoundary${crypto.randomBytes(12).toString('hex')}`
  /** @type {Buffer[]} */
  const parts = []

  for (const [key, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`, 'utf8'))
  }

  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: audio/wav\r\n\r\n`, 'utf8'))
  parts.push(wavBuffer)
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'))

  return {
    boundary,
    bodyBuffer: Buffer.concat(parts),
  }
}

/**
 * Transcribes a WAV audio file via the Whisper `/inference` endpoint and filters out hallucinated segments.
 *
 * @param {string} wavFilePath - Path to the audio file on disk.
 * @param {Object} [options={}]
 * @param {string} [options.language='ru'] - ISO-639-1 language hint passed to Whisper.
 * @param {number} [options.timeoutMs=7_200_000] - Request timeout in milliseconds (defaults to 2 hours).
 * @returns {Promise<{
 *   text: string,
 *   language: string,
 *   segments: Array<{ startSec: number, endSec: number, text: string, avgLogprob: number|null }>
 * }>}
 */
export async function transcribeAudioFile(wavFilePath, { language = 'ru', timeoutMs = DEFAULT_WHISPER_TIMEOUT_MS } = {}) {
  const audioBuffer = await fs.readFile(wavFilePath)

  const { boundary, bodyBuffer } = buildMultipartWavPayload(audioBuffer, path.basename(wavFilePath), {
    temperature: '0.0',
    temperature_inc: '0.0',
    response_format: 'verbose_json',
    language,
  })

  const endpoint = `${config.ai.whisperUrl}/inference`

  log.debug(`POST ${endpoint} (${path.basename(wavFilePath)})`)

  let data
  try {
    data = await postJsonLongRunning(endpoint, {
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      bodyBuffer,
      timeoutMs: timeoutMs ?? DEFAULT_WHISPER_TIMEOUT_MS,
    })
  } catch (err) {
    throw new Error(`[WHISPER] ${err?.message || err}`)
  }

  if (!data || !Array.isArray(data.segments)) {
    const bodyPreview = typeof data === 'object' ? JSON.stringify(data).slice(0, 300) : String(data).slice(0, 300)
    throw new Error(`[WHISPER] Server returned a response without a segments array (endpoint=${endpoint}): ${bodyPreview}`)
  }

  const segments = data.segments
    .map((seg) => {
      const avgLogprob = typeof seg.avg_logprob === 'number' && Number.isFinite(seg.avg_logprob) ? Number(seg.avg_logprob.toFixed(4)) : null
      const noSpeechProb = typeof seg.no_speech_prob === 'number' && Number.isFinite(seg.no_speech_prob) ? seg.no_speech_prob : null

      // Whisper returns either float seconds (`start`/`end`) or centisecond integers (`t0`/`t1`)
      return {
        startSec: Number((seg.start ?? (seg.t0 ? seg.t0 / 100 : 0)).toFixed(3)),
        endSec: Number((seg.end ?? (seg.t1 ? seg.t1 / 100 : 0)).toFixed(3)),
        text: String(seg.text || '').trim(),
        avgLogprob,
        noSpeechProb,
      }
    })
    .filter((seg) => !isHallucinationSegment(seg.text, seg.noSpeechProb))
    .map(({ noSpeechProb: _ignored, ...cleanSeg }) => cleanSeg)

  const filteredText = segments
    .map((s) => s.text)
    .join(' ')
    .trim()

  return {
    text: filteredText,
    language: data.language || language,
    segments,
  }
}
