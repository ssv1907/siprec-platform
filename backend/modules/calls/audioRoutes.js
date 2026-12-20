// backend/modules/calls/audioRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router for HTTP range-capable audio playback of recorded calls.
 * Enforces row-level ACL checks, resolves archived `.mp4` or working `.wav` files on disk,
 * and records an audit event on initial playback start.
 */

import { Router } from 'express'
import { logAudit } from '../../core/audit.js'
import { audioRateLimiter } from '../../core/rateLimit.js'
import { requireAudioAuth } from '../auth/authMiddleware.js'
import { resolveExistingAudioPath, streamAudioResponse } from './audioStream.js'
import { getCallAudioPaths } from './callsService.js'

/** Express router for `/api/calls/:id/audio`. */
export const audioRouter = Router()

/**
 * `GET /api/calls/:id/audio`
 * Streams the call recording with HTTP `Range` support (accepts Bearer header or `?token=` query param).
 * Logs `calls.audio_played` once when playback begins (`Range` starting at byte 0).
 */
audioRouter.get('/api/calls/:id/audio', audioRateLimiter, requireAudioAuth, async (req, res, next) => {
  try {
    const callId = Number(req.params.id)
    if (!Number.isInteger(callId) || callId <= 0) {
      return res.status(400).json({ error: 'Invalid call ID.' })
    }

    const call = await getCallAudioPaths({ callId, user: req.user })
    if (!call) {
      return res.status(404).json({ error: 'Recording not found or unavailable.' })
    }

    // Prefer the compressed archive file; fall back to the temporary WAV while archival is pending
    const resolvedPath = await resolveExistingAudioPath([call.archive_mp3_path, call.work_wav_path])

    if (!resolvedPath) {
      return res.status(404).json({ error: 'Audio file not found on disk.' })
    }

    const { isInitialPlay } = await streamAudioResponse(req, res, resolvedPath)
    if (isInitialPlay) {
      await logAudit({
        userId: req.user.id,
        userEmail: req.user.email || req.user.username,
        action: 'calls.audio_played',
        targetType: 'call',
        targetId: callId,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] || null,
      })
    }
  } catch (err) {
    return next(err)
  }
})
