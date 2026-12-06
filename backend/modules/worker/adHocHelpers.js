// backend/modules/worker/adHocHelpers.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Worker utilities for processing CUCM Ad-Hoc conference recordings:
 * concurrency limiting for Whisper ASR jobs, `.adhoc.json` manifest loading/cleanup,
 * Jaccard + time-overlap echo deduplication between near-end and conference-bridge tracks,
 * and near-track participant owner resolution.
 */

import fs from 'node:fs/promises'
import { getAdHocManifestPath } from '../siprec/adHocAudioMixer.js'

/** Maximum number of concurrent Whisper transcription tasks per worker process. */
export const WHISPER_CONCURRENCY = Math.max(1, Number(process.env.WHISPER_CONCURRENCY) || 2)
/** Per-track Whisper transcription timeout in milliseconds. */
export const WHISPER_TASK_TIMEOUT_MS = Math.max(10_000, Number(process.env.WHISPER_TASK_TIMEOUT_MS) || 180_000)

/**
 * Creates a FIFO async counting semaphore restricting concurrent execution to `maxConcurrent` slots.
 *
 * @param {number} maxConcurrent - Maximum number of simultaneously running tasks.
 * @returns {<T>(taskFn: () => Promise<T>) => Promise<T>}
 */
export function createAsyncSemaphore(maxConcurrent) {
  let active = 0
  /** @type {Array<(value?: any) => void>} */
  const waiters = []

  return async function runWithSlot(taskFn) {
    if (active >= maxConcurrent) {
      await new Promise((resolve) => waiters.push(resolve))
    }
    active += 1
    try {
      return await taskFn()
    } finally {
      active -= 1
      const next = waiters.shift()
      if (next) next()
    }
  }
}

/**
 * Reads and parses the `.adhoc.json` sidecar manifest next to `wavPath`, returning `data: null` if absent.
 *
 * @param {string} wavPath - Path to the mixed Ad-Hoc WAV file.
 * @param {{ warn: (...args: any[]) => void }} log - Logger instance.
 * @param {string|number} callId - Call ID for diagnostic logging.
 * @returns {Promise<{ manifestPath: string, data: any|null }>}
 */
export async function loadAdHocManifest(wavPath, log, callId) {
  const manifestPath = getAdHocManifestPath(wavPath)
  try {
    const raw = await fs.readFile(manifestPath, 'utf8')
    return { manifestPath, data: JSON.parse(raw) }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      log.warn(`[callId=${callId}] Error reading Ad-Hoc manifest (${manifestPath}):`, err.message)
    }
    return { manifestPath, data: null }
  }
}

/**
 * Removes the `.adhoc.json` manifest file and its associated temporary per-track WAV directory.
 *
 * @param {string|null|undefined} manifestPath
 * @param {{ tracksDir?: string }|null|undefined} manifestData
 * @returns {Promise<void>}
 */
export async function cleanupAdHocBundle(manifestPath, manifestData) {
  if (manifestPath) {
    await fs.unlink(manifestPath).catch(() => {})
  }
  if (manifestData?.tracksDir) {
    await fs.rm(manifestData.tracksDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Lowercases text, strips punctuation, and splits into whitespace-delimited tokens. */
function tokenizeNormalized(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-zа-яё0-9\s]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clean ? clean.split(' ') : []
}

/**
 * Detects whether a segment transcribed from the conference bridge (`farSeg`) duplicates an already-captured
 * `near_end` segment (requiring >= 50% time overlap with a 0.35s tolerance and >= 0.65 token Jaccard similarity).
 *
 * @param {{ startSec: number, endSec: number, text: string }} farSeg
 * @param {Array<{ startSec: number, endSec: number, text: string }>} nearSegments
 * @returns {boolean}
 */
export function isDuplicateOfNearSegments(farSeg, nearSegments) {
  const farTokens = tokenizeNormalized(farSeg.text)
  if (farTokens.length === 0) return true

  const farSet = new Set(farTokens)
  const farDur = Math.max(0.2, Number(farSeg.endSec) - Number(farSeg.startSec))

  for (const nearSeg of nearSegments) {
    const overlapStart = Math.max(Number(farSeg.startSec), Number(nearSeg.startSec) - 0.35)
    const overlapEnd = Math.min(Number(farSeg.endSec), Number(nearSeg.endSec) + 0.35)
    const overlapDur = overlapEnd - overlapStart
    if (0 >= overlapDur) continue

    const nearDur = Math.max(0.2, Number(nearSeg.endSec) - Number(nearSeg.startSec))
    const timeRatio = overlapDur / Math.min(farDur, nearDur)
    if (0.5 > timeRatio) continue

    const nearTokens = tokenizeNormalized(nearSeg.text)
    if (nearTokens.length === 0) continue

    let intersection = 0
    for (const tok of farSet) {
      if (nearTokens.includes(tok)) intersection += 1
    }
    const unionSize = new Set([...farSet, ...nearTokens]).size || 1
    const jaccard = intersection / unionSize
    if (jaccard >= 0.65) {
      return true
    }
  }

  return false
}

function extractExactSipUser(sipAor) {
  const m = /^(?:sips?:)?([^@;>\s]+)/i.exec(String(sipAor || '').trim())
  return m ? m.at(1) : ''
}

/**
 * Matches a near-end Ad-Hoc audio track back to its `call_participants` row by `device_name` first,
 * falling back to the exact SIP user / directory number in `sip_aor`.
 *
 * @param {{ ownerDn?: string, ownerDeviceName?: string }} track
 * @param {Array<{ device_name?: string, sip_aor?: string, [key: string]: any }>} participants
 * @returns {Object|null}
 */
export function resolveNearOwnerParticipant(track, participants) {
  const dn = String(track.ownerDn || '').trim()
  const dev = String(track.ownerDeviceName || '').trim()

  if (dev) {
    const byDev = participants.find((p) => String(p.device_name || '').trim() === dev)
    if (byDev) return byDev
  }
  if (dn) {
    const byExactAor = participants.find((p) => extractExactSipUser(p.sip_aor) === dn)
    if (byExactAor) return byExactAor
  }
  return null
}
