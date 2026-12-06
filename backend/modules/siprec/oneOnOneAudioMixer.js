// backend/modules/siprec/oneOnOneAudioMixer.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview FFmpeg audio assembler for point-to-point (`1on1`) SIPREC calls.
 * Filters out mirror-duplicate BiB legs, orders near-end (left channel) and far-end (right channel)
 * tracks, pads shorter legs to equal length, normalizes dynamics, and produces a 16kHz PCM WAV.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { createLogger } from '../../core/logger.js'

const execFileAsync = promisify(execFile)
const log = createLogger('1ON1-MIXER')

const KNOWN_FFMPEG_FLAGS = new Set(['-y', '-i', '-af', '-filter_complex', '-map', '-ac', '-ar', '-c:a'])

/** Guards `execFile` invocations against unexpected CLI flags in dynamically constructed `ffmpeg` args. */
function validateFfmpegArgs(args) {
  const bad = args.filter((a) => a.startsWith('-') && !KNOWN_FFMPEG_FLAGS.has(a))
  if (bad.length > 0) {
    throw new Error(`Invalid ffmpeg flag in arguments: ${bad.join(', ')}`)
  }
}

/** Orders two leg file descriptors as `[nearLeg, farLeg]` based on filename leg markers (`nearend`/`farend`). */
function orderNearAndFarLegs(existingFiles) {
  const first = existingFiles.at(0)
  const second = existingFiles.at(1)
  if (!first || !second) return [first, second]

  const name1 = path.basename(first.path).toLowerCase()
  const name2 = path.basename(second.path).toLowerCase()

  const isFirstFar = name1.includes('farend') || name1.includes('_far_')
  const isSecondNear = name2.includes('nearend') || name2.includes('_near_')

  if (isFirstFar || isSecondNear) {
    return [second, first]
  }
  return [first, second]
}

/** Probes media duration in seconds using `ffprobe`, returning `null` if unavailable. */
async function probeDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath])
    const d = Number.parseFloat(stdout.trim())
    return Number.isFinite(d) ? d : null
  } catch {
    return null
  }
}

/**
 * Merges recorded `1on1` SIPREC leg WAVs into `targetWavPath` (stereo `L=near, R=far` when two legs exist,
 * or normalized mono when only one leg was captured) and unlinks all temporary leg files afterward.
 *
 * @param {string[]} legFiles - Temporary raw leg WAV paths recorded by FreeSWITCH.
 * @param {string} targetWavPath - Destination path for the mixed 16kHz PCM WAV file.
 * @param {Array<{ path: string, isMirrorDuplicate?: boolean }>} [recordedTracks=[]] - Track metadata used to exclude mirror BiB duplicates.
 * @returns {Promise<boolean>} `true` if at least one non-empty leg (> 44 bytes) was mixed; `false` otherwise.
 */
export async function mixOneOnOneLegFiles(legFiles, targetWavPath, recordedTracks = []) {
  const mirrorPaths = new Set((recordedTracks || []).filter((t) => t.isMirrorDuplicate).map((t) => t.path))
  const primaryCandidates = legFiles.filter((p) => !mirrorPaths.has(p))
  const candidateList = primaryCandidates.length > 0 ? primaryCandidates : legFiles

  /** @type {Array<{ path: string, size: number }>} */
  const existingFiles = []
  for (const filePath of candidateList) {
    try {
      const st = await fs.stat(filePath)
      // Skip empty WAV files containing only the 44-byte RIFF header
      if (st.size > 44) {
        existingFiles.push({ path: filePath, size: st.size })
      }
    } catch {
      // Ignore missing or unreadable leg files
    }
  }

  if (existingFiles.length === 0) {
    return false
  }

  if (existingFiles.length === 1) {
    const onlyLeg = existingFiles.at(0)
    const monoArgs = ['-y', '-i', onlyLeg.path, '-af', 'pan=mono|c0=c0,dynaudnorm=f=150:g=15:p=0.9', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', targetWavPath]
    validateFfmpegArgs(monoArgs)
    log.info(`Normalizing 1 mono track (${onlyLeg.size} bytes) -> ${targetWavPath}`)
    await execFileAsync('ffmpeg', monoArgs)
  } else {
    const [nearLeg, farLeg] = orderNearAndFarLegs(existingFiles)
    log.info(`Mixing 2 legs 1-on-1 in STEREO (near=${nearLeg.size} bytes -> L, far=${farLeg.size} bytes -> R) -> ${targetWavPath}`)

    const durations = await Promise.all([probeDurationSec(nearLeg.path), probeDurationSec(farLeg.path)])
    const longest = durations.filter((d) => d !== null).length === durations.length ? Math.max(...durations) : null

    // Pad both channels to the longest track duration before stereo amerge to prevent early truncation
    const pads = longest !== null ? `,apad=whole_dur=${longest.toFixed(3)}` : ''
    const filter = [`[0:a]pan=mono|c0=c0${pads}[padL]`, `[1:a]pan=mono|c0=c0${pads}[padR]`, '[padL][padR]amerge=inputs=2[st]', '[st]dynaudnorm=f=150:g=15:p=0.9[stn]'].join(';')

    const stereoArgs = ['-y', '-i', nearLeg.path, '-i', farLeg.path, '-filter_complex', filter, '-map', '[stn]', '-ac', '2', '-ar', '16000', '-c:a', 'pcm_s16le', targetWavPath]
    validateFfmpegArgs(stereoArgs)
    await execFileAsync('ffmpeg', stereoArgs)
  }

  for (const tempFile of legFiles) {
    await fs.unlink(tempFile).catch(() => {})
  }

  return true
}
