// backend/modules/siprec/adHocAudioMixer.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview FFmpeg audio assembler for CUCM Ad-Hoc conference SIPREC sessions.
 * Time-aligns individual near-end and far-end recorded leg WAVs via `adelay`, normalizes dynamics,
 * mixes a centered 16kHz mono reference WAV for playback/ASR, and writes a `.adhoc.json` track manifest
 * so the worker can diarize near-end speakers individually without crosstalk.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { config } from '../../core/config.js'
import { createLogger } from '../../core/logger.js'

const execFileAsync = promisify(execFile)
const log = createLogger('ADHOC-MIXER')

/**
 * Returns the sidecar JSON manifest path corresponding to a mixed Ad-Hoc WAV file.
 *
 * @param {string} wavPath - Path to the mixed `finalWavPath`.
 * @returns {string}
 */
export function getAdHocManifestPath(wavPath) {
  return `${wavPath}.adhoc.json`
}

/** Probes media duration in seconds using `ffprobe`, returning `0` on failure. */
async function probeDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath])
    const d = Number.parseFloat(stdout.trim())
    return Number.isFinite(d) ? d : 0
  } catch {
    return 0
  }
}

/**
 * Time-aligns and mixes all valid recorded SIPREC legs of an Ad-Hoc conference into a single
 * 16kHz 16-bit mono WAV (`callCtx.finalWavPath`), exports isolated normalized `near_*.wav` tracks
 * and `master_far.wav` into a temporary directory, writes the `.adhoc.json` manifest, and deletes raw leg files.
 *
 * @param {Object} callCtx - Active Ad-Hoc call context from SIPREC ingest.
 * @param {string} [callCtx.sessionKey] - Unique conference session key.
 * @param {string} [callCtx.bridgeId] - CUCM conference bridge identifier.
 * @param {string} callCtx.finalWavPath - Destination path for the mixed mono WAV file.
 * @param {Array<{ path: string, legLabel?: string, offsetSec?: number, ownerDn?: string, ownerDeviceName?: string, ownerDisplayName?: string }>} [callCtx.recordedTracks=[]]
 * @param {string[]} [callCtx.recordedLegFiles=[]] - Raw temporary leg WAV files to unlink after mixing.
 * @returns {Promise<{ manifestPath: string, tracksDir: string }|null>} Paths to manifest and tracks dir, or `null` if no valid audio (> 44-byte WAV header) was recorded.
 */
export async function buildAdHocAudioBundle(callCtx) {
  /** @type {Array<{ path: string, legLabel?: string, offsetSec?: number, ownerDn?: string, ownerDeviceName?: string, ownerDisplayName?: string, size: number, durSec: number }>} */
  const validTracks = []
  for (const track of callCtx.recordedTracks || []) {
    try {
      const st = await fs.stat(track.path)
      // Skip empty WAV files containing only the 44-byte RIFF header
      if (st.size > 44) {
        const durSec = await probeDurationSec(track.path)
        validTracks.push({ ...track, size: st.size, durSec })
      }
    } catch {
      // Ignore missing or unreadable track files
    }
  }

  if (validTracks.length === 0) {
    return null
  }

  const safeSession = String(callCtx.sessionKey || 'adhoc').replace(/[^a-zA-Z0-9_-]/g, '_')
  const tracksDir = path.join(config.storage.workAudioDir, `adhoc_tracks_${safeSession}_${Date.now()}`)
  await fs.mkdir(tracksDir, { recursive: true })

  const nearTracks = validTracks.filter((t) => String(t.legLabel).includes('near'))
  const farTracks = validTracks.filter((t) => String(t.legLabel).includes('far'))
  const otherTracks = validTracks.filter((t) => !String(t.legLabel).includes('near') && !String(t.legLabel).includes('far'))

  /** @type {Array<{ path: string, offsetSec: number, ownerDn: string, ownerDeviceName: string, ownerDisplayName: string }>} */
  const exportedNear = []
  for (const [i, t] of nearTracks.entries()) {
    const outNearPath = path.join(tracksDir, `near_${i}.wav`)
    const delayMs = Math.max(0, Math.round((t.offsetSec || 0) * 1000))
    const af = delayMs > 0 ? `pan=mono|c0=c0,adelay=${delayMs}|${delayMs},dynaudnorm=f=150:g=15:p=0.9` : 'pan=mono|c0=c0,dynaudnorm=f=150:g=15:p=0.9'
    await execFileAsync('ffmpeg', ['-y', '-i', t.path, '-af', af, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outNearPath])
    exportedNear.push({
      path: outNearPath,
      offsetSec: t.offsetSec || 0,
      ownerDn: t.ownerDn || '',
      ownerDeviceName: t.ownerDeviceName || '',
      ownerDisplayName: t.ownerDisplayName || '',
    })
  }

  // Pick the longest far/conference-bridge track as the master far-end reference
  let masterFarPath = null
  const bestFar = [...farTracks, ...otherTracks].sort((a, b) => b.durSec - a.durSec).at(0)
  if (bestFar) {
    masterFarPath = path.join(tracksDir, 'master_far.wav')
    const delayMs = Math.max(0, Math.round((bestFar.offsetSec || 0) * 1000))
    const af = delayMs > 0 ? `pan=mono|c0=c0,adelay=${delayMs}|${delayMs},dynaudnorm=f=150:g=15:p=0.9` : 'pan=mono|c0=c0,dynaudnorm=f=150:g=15:p=0.9'
    await execFileAsync('ffmpeg', ['-y', '-i', bestFar.path, '-af', af, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', masterFarPath])
  }

  /** @type {string[]} */
  const centerSources = []
  if (masterFarPath) {
    centerSources.push(masterFarPath)
    const firstNear = exportedNear.at(0)
    if (firstNear) {
      centerSources.push(firstNear.path)
    }
  } else {
    for (const nt of exportedNear) {
      centerSources.push(nt.path)
    }
  }

  if (centerSources.length === 1) {
    await execFileAsync('ffmpeg', ['-y', '-i', String(centerSources.at(0)), '-af', 'dynaudnorm=f=150:g=15:p=0.9', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', callCtx.finalWavPath])
  } else {
    const inputArgs = centerSources.flatMap((src) => ['-i', src])
    const inputPads = centerSources.map((_, idx) => `[${idx}:a]`).join('')
    const filter = `${inputPads}amix=inputs=${centerSources.length}:duration=longest:dropout_transition=0:normalize=0,dynaudnorm=f=150:g=15:p=0.9[out]`
    await execFileAsync('ffmpeg', ['-y', ...inputArgs, '-filter_complex', filter, '-map', '[out]', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', callCtx.finalWavPath])
  }

  const manifestPath = getAdHocManifestPath(callCtx.finalWavPath)
  await fs.writeFile(
    manifestPath,
    JSON.stringify({
      tracksDir,
      bridgeId: callCtx.bridgeId || '',
      nearTracks: exportedNear,
      masterFarPath,
    }),
    'utf8',
  )

  for (const tempFile of callCtx.recordedLegFiles || []) {
    await fs.unlink(tempFile).catch(() => {})
  }

  log.info(`Ad-Hoc conference mixed to mono-WAV centered (${exportedNear.length} near tracks, far=${masterFarPath ? 'yes' : 'no'}) -> ${callCtx.finalWavPath}`)
  return { manifestPath, tracksDir }
}
