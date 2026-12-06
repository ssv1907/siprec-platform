// backend/modules/worker/audioProcessor.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview FFmpeg/FFprobe audio transcoding helpers for the AI worker and archiver.
 * Normalizes mono recordings to 16kHz PCM WAV, splits dual-channel/dual-stream stereo files
 * into separate near/far mono WAVs, extracts time-sliced segments, and compresses recordings to Opus/MP4 archives.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createLogger } from '../../core/logger.js'
import { runMediaBinary } from './mediaExec.js'

const log = createLogger('AUDIO-PROC')

const TARGET_FORMAT_ARGS = ['-ar', '16000', '-c:a', 'pcm_s16le', '-rf64', 'never']

/**
 * Probes audio stream descriptors (`index`, `codec_type`, `channels`, `channel_layout`) via `ffprobe`.
 *
 * @param {string} inputPath
 * @returns {Promise<Array<{ index?: number, codec_type?: string, channels?: number|string, channel_layout?: string }>>}
 */
async function probeAudioStreams(inputPath) {
  const { stdout } = await runMediaBinary('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,channels,channel_layout', '-of', 'json', inputPath])
  const parsed = JSON.parse(stdout || '{}')
  return Array.isArray(parsed.streams) ? parsed.streams.filter((s) => s.codec_type === 'audio') : []
}

/**
 * Converts a single-channel audio file to 16kHz 16-bit mono PCM WAV.
 * Throws if `inputPath` has more than 1 channel (stereo files must use `splitStereoChannels`).
 *
 * @param {string} inputPath - Source audio file path.
 * @param {string} outputPath - Destination 16kHz mono WAV path.
 * @returns {Promise<string>} Resolved `outputPath`.
 */
export async function normalizeToMono16k(inputPath, outputPath) {
  const audioStreams = await probeAudioStreams(inputPath)
  const first = audioStreams.at(0)
  const channels = first ? Number(first.channels || 1) : 0

  if (channels > 1) {
    throw new Error(`[AUDIO-PROC] normalizeToMono16k received ${channels}-channel file (${inputPath}) — stereo should be processed by splitStereoChannels and CUCM pipeline, check the path selection in pipelineRunner`)
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true })
  await runMediaBinary('ffmpeg', ['-y', '-vn', '-i', inputPath, '-ac', '1', ...TARGET_FORMAT_ARGS, outputPath])
  return outputPath
}

/**
 * Splits a two-channel recording (either two mono audio streams `0:a:0` / `0:a:1` or one interleaved
 * 2-channel stereo stream) into separate 16kHz mono PCM WAV files (`leftOutPath` and `rightOutPath`).
 *
 * @param {string} inputPath - Source dual-channel or dual-stream audio file.
 * @param {string} leftOutPath - Output WAV path for channel 0 (near-end).
 * @param {string} rightOutPath - Output WAV path for channel 1 (far-end).
 * @returns {Promise<{ leftPath: string, rightPath: string }>}
 */
export async function splitStereoChannels(inputPath, leftOutPath, rightOutPath) {
  const audioStreams = await probeAudioStreams(inputPath)

  if (audioStreams.length === 0) {
    throw new Error(`[AUDIO-PROC] splitStereoChannels: no audio streams found in file (${inputPath})`)
  }

  await fs.mkdir(path.dirname(leftOutPath), { recursive: true })

  const first = audioStreams.at(0)
  const second = audioStreams.at(1)

  if (first && second && audioStreams.length >= 2 && Number(first.channels) === 1 && Number(second.channels) === 1) {
    await runMediaBinary('ffmpeg', ['-y', '-vn', '-i', inputPath, '-map', '0:a:0', ...TARGET_FORMAT_ARGS, leftOutPath, '-map', '0:a:1', ...TARGET_FORMAT_ARGS, rightOutPath])
    return { leftPath: leftOutPath, rightPath: rightOutPath }
  }

  if (first && Number(first.channels) === 2) {
    await runMediaBinary('ffmpeg', ['-y', '-vn', '-i', inputPath, '-filter_complex', '[0:a]pan=mono|c0=c0[left];[0:a]pan=mono|c0=c1[right]', '-map', '[left]', ...TARGET_FORMAT_ARGS, leftOutPath, '-map', '[right]', ...TARGET_FORMAT_ARGS, rightOutPath])
    return { leftPath: leftOutPath, rightPath: rightOutPath }
  }

  throw new Error(`[AUDIO-PROC] splitStereoChannels: expected recording on two (one stereo stream or two mono streams), received: streams=${audioStreams.length}, channels in first=${first?.channels} (${inputPath}) — mono should be processed by CMS pipeline`)
}

/**
 * Extracts a time slice `[startSec, endSec]` from `inputPath` into a 16kHz mono PCM WAV file.
 *
 * @param {string} inputPath - Source audio file path.
 * @param {number} startSec - Clip start offset in seconds.
 * @param {number} endSec - Clip end offset in seconds.
 * @param {string} outputPath - Destination WAV path.
 * @returns {Promise<string>} Resolved `outputPath`.
 */
export async function extractSegmentWav(inputPath, startSec, endSec, outputPath) {
  const duration = Math.max(0.1, Number((endSec - startSec).toFixed(3)))
  await fs.mkdir(path.dirname(outputPath), { recursive: true })

  await runMediaBinary('ffmpeg', ['-y', '-ss', String(Math.max(0, startSec)), '-t', String(duration), '-i', inputPath, '-ac', '1', ...TARGET_FORMAT_ARGS, outputPath])

  return outputPath
}

/**
 * Compresses a raw WAV recording into an Opus-encoded MP4 container (`+faststart` for HTTP streaming).
 *
 * @param {string} inputPath - Source WAV file path.
 * @param {string} archivePath - Destination `.mp4` archive path.
 * @param {Object} [options={}]
 * @param {string} [options.bitrate='32k'] - Target Opus audio bitrate.
 * @returns {Promise<string>} Resolved `archivePath`.
 */
export async function compressToArchive(inputPath, archivePath, { bitrate = '32k' } = {}) {
  await fs.mkdir(path.dirname(archivePath), { recursive: true })
  await runMediaBinary('ffmpeg', ['-y', '-vn', '-i', inputPath, '-c:a', 'libopus', '-b:a', bitrate, '-vbr', 'on', '-application', 'voip', '-movflags', '+faststart', archivePath])

  log.debug(`Audio compressed to archive: ${archivePath}`)
  return archivePath
}
