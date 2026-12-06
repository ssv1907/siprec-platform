// backend/modules/worker/mediaExec.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Safe subprocess execution wrapper for `ffmpeg`/`ffprobe` binaries
 * with a 30-minute hard timeout (`SIGKILL`) and audio stream inspection helpers.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const MEDIA_BINARY_TIMEOUT_MS = 30 * 60 * 1000

/**
 * Executes a media CLI binary (`ffmpeg` or `ffprobe`) via `execFile` without shell interpolation,
 * enforcing a 10 MB output buffer and a 30-minute `SIGKILL` timeout.
 *
 * @param {string} bin - Binary executable name or path (e.g., `'ffmpeg'`, `'ffprobe'`).
 * @param {string[]} args - CLI argument vector.
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export async function runMediaBinary(bin, args) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: MEDIA_BINARY_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    return { stdout, stderr }
  } catch (err) {
    if (err.killed) {
      throw new Error(`[${bin}] Timeout exceeded ${MEDIA_BINARY_TIMEOUT_MS / 60000} minutes (arguments: ${args.join(' ')})`)
    }
    const detail = err.stderr ? String(err.stderr).slice(-500) : err.message
    throw new Error(`[${bin}] Execution error (${args.join(' ')}): ${detail}`)
  }
}

/**
 * Probes an audio file via `ffprobe` and returns its duration, channel count, and sample rate.
 * Throws if no audio stream is present in the container.
 *
 * @param {string} filePath - Path to the audio file on disk.
 * @returns {Promise<{ durationSec: number, channels: number, sampleRate: number }>}
 */
export async function inspectAudioFile(filePath) {
  const { stdout } = await runMediaBinary('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,channels,sample_rate', '-of', 'json', filePath])

  const parsed = JSON.parse(stdout || '{}')
  const streams = Array.isArray(parsed.streams) ? parsed.streams : []

  const stream = streams.find((s) => s.codec_type === 'audio') || null
  const format = parsed.format || {}

  if (!stream) {
    throw new Error(`ffprobe did not find an audio stream in the file (${filePath}) — is the recording damaged?`)
  }

  return {
    durationSec: Number(parseFloat(format.duration || '0').toFixed(2)),
    channels: Number(stream.channels || 1),
    sampleRate: Number(stream.sample_rate || 0),
  }
}
