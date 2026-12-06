// backend/modules/calls/audioStream.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview HTTP `200`/`206` byte-range audio streaming utilities for browser `<audio>` playback.
 * Handles MIME resolution, candidate file lookup, RFC 7233 `Range` header parsing,
 * and leak-free stream cleanup on client abort.
 */

import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { createLogger } from '../../core/logger.js'

const log = createLogger('AUDIO-STREAM')

/** @type {Record<string, string>} */
const MIME_BY_EXT = Object.freeze({
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
})

function resolveAudioMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

/**
 * Returns the first path from `candidatePaths` that exists on disk and is a regular file,
 * or `null` if none are readable.
 *
 * @param {Array<string|null|undefined>} candidatePaths - Ordered list of candidate filesystem paths.
 * @returns {Promise<string|null>}
 */
export async function resolveExistingAudioPath(candidatePaths) {
  for (const filePath of candidatePaths.filter(Boolean)) {
    try {
      const stat = await fsPromises.stat(filePath)
      if (stat.isFile()) {
        return filePath
      }
    } catch {
      // Ignore missing/unreadable candidate and try the next fallback path
    }
  }
  return null
}

/** Pipes a file read stream to `res` and destroys the stream early if the client disconnects. */
function pipeStreamSafely(filePath, res, options = undefined) {
  const stream = fs.createReadStream(filePath, options)

  const cleanup = () => {
    if (!stream.destroyed) {
      stream.destroy()
    }
  }

  res.on('close', cleanup)
  res.on('error', cleanup)

  stream.on('error', (err) => {
    log.error(`Error reading audio file "${filePath}":`, err)
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error reading audio file from disk.' })
    } else if (!res.writableEnded) {
      res.end()
    }
  })

  stream.pipe(res)
}

/** Parses an HTTP `Range: bytes=start-end` header (including suffix ranges `bytes=-N`) into inclusive byte bounds. */
function parseByteRange(rangeHeader, fileSize) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) {
    return null
  }

  const [, startStr, endStr] = match
  if (!startStr && !endStr) {
    return null
  }

  if (!startStr) {
    const suffixLength = Number.parseInt(endStr, 10)
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return null
    }
    const start = Math.max(0, fileSize - suffixLength)
    return { start, end: fileSize - 1 }
  }

  const start = Number.parseInt(startStr, 10)
  const end = endStr ? Number.parseInt(endStr, 10) : fileSize - 1

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
    return null
  }

  return { start, end: Math.min(end, fileSize - 1) }
}

/**
 * Streams `filePath` to an Express response with full `Accept-Ranges: bytes` support (`200` or `206 Partial Content`).
 * Responds with `416 Range Not Satisfiable` on malformed or out-of-bounds `Range` headers.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} filePath - Verified path to the audio file on disk.
 * @returns {Promise<{ isInitialPlay: boolean }>} `isInitialPlay` is `true` for un-ranged requests (used to deduplicate audit logs).
 */
export async function streamAudioResponse(req, res, filePath) {
  const stat = await fsPromises.stat(filePath)
  const fileSize = stat.size
  const contentType = resolveAudioMimeType(filePath)

  if (fileSize === 0) {
    res.writeHead(200, {
      'Content-Length': 0,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
    })
    res.end()
    return { isInitialPlay: true }
  }

  const rangeHeader = req.headers.range
  if (!rangeHeader) {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
    })
    pipeStreamSafely(filePath, res)
    return { isInitialPlay: true }
  }

  const parsedRange = parseByteRange(rangeHeader, fileSize)
  if (!parsedRange) {
    res.status(416).set('Content-Range', `bytes */${fileSize}`).end()
    return { isInitialPlay: false }
  }

  const { start, end } = parsedRange
  const chunkSize = end - start + 1

  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkSize,
    'Content-Type': contentType,
    'Cache-Control': 'private, max-age=3600',
  })

  pipeStreamSafely(filePath, res, { start, end })
  return { isInitialPlay: false }
}
