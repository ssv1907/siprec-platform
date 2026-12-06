// backend/modules/employees/employeesRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router for employee directory browsing, CUCM recording profile discovery,
 * auto-enrollment settings, manual recording/enrollment lifecycle controls, and voiceprint duplicate merging.
 */

import { Router } from 'express'
import { getRollingEnrollmentSettings, saveRollingEnrollmentSettings, setEmployeeEndpointsRecording, startEmployeeRollingEnrollment, stopEmployeeRollingEnrollment } from '../../sources/cucm/rollingEnrollmentService.js'
import { requireAuth, requireRole } from '../auth/authMiddleware.js'
import { findVoiceprintDuplicates, mergeEmployeeProfiles } from '../biometrics/voiceprintMergeService.js'
import { getCucmRecordingProfiles, listEmployees } from './employeesDirectoryService.js'

/** Express router for `/api/employees*` and `/api/cucm/recording-profiles`. */
export const employeesRouter = Router()

const ALLOWED_ENROLLMENT_STATUSES = new Set(['pending', 'enrolling', 'enrolled', 'permanent'])
const ALLOWED_REC_FILTERS = new Set(['on', 'off'])
const ALLOWED_SORT_FIELDS = new Set(['fullName', 'department', 'enrollmentStatus', 'cleanSpeechSec', 'enrolledCallsCnt', 'qualityScore', 'recordingStatus', 'recordingProfile'])
const ALLOWED_SORT_DIRS = new Set(['asc', 'desc'])

/**
 * `GET /api/employees`
 * Returns a paginated, sorted employee list with endpoints, voiceprint quality, and active departments,
 * filtered by query params and scoped to `req.user` ACL.
 */
employeesRouter.get('/api/employees', requireAuth, async (req, res, next) => {
  try {
    const search = typeof req.query?.q === 'string' ? req.query.q.trim() : ''
    const statusFilter = typeof req.query?.status === 'string' ? req.query.status.trim() : ''
    const recFilter = typeof req.query?.recFilter === 'string' ? req.query.recFilter.trim() : ''
    const includeInactive = req.query?.includeInactive === 'true'
    const sortBy = typeof req.query?.sortBy === 'string' ? req.query.sortBy.trim() : 'fullName'
    const sortDir = typeof req.query?.sortDir === 'string' ? req.query.sortDir.trim().toLowerCase() : 'asc'

    if (recFilter && !ALLOWED_REC_FILTERS.has(recFilter)) {
      return res.status(400).json({ error: 'Invalid recFilter parameter.' })
    }
    if (statusFilter && !ALLOWED_ENROLLMENT_STATUSES.has(statusFilter)) {
      return res.status(400).json({ error: 'Invalid status parameter.' })
    }
    if (!ALLOWED_SORT_FIELDS.has(sortBy)) {
      return res.status(400).json({ error: 'Invalid sortBy field.' })
    }
    if (!ALLOWED_SORT_DIRS.has(sortDir)) {
      return res.status(400).json({ error: 'Invalid sortDir direction (expected asc or desc).' })
    }

    const rawLimit = req.query?.limit !== undefined ? Number(req.query.limit) : 30
    const rawOffset = req.query?.offset !== undefined ? Number(req.query.offset) : 0
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || !Number.isInteger(rawOffset) || rawOffset < 0) {
      return res.status(400).json({ error: 'Invalid pagination parameters limit/offset.' })
    }

    const data = await listEmployees({
      user: req.user,
      search,
      statusFilter,
      recFilter,
      includeInactive,
      sortBy,
      sortDir,
      limit: Math.min(100, rawLimit),
      offset: rawOffset,
    })

    return res.json(data)
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/cucm/recording-profiles`
 * Fetches CUCM recording profiles via AXL along with active endpoint counts (admin only).
 */
employeesRouter.get('/api/cucm/recording-profiles', requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const profiles = await getCucmRecordingProfiles()
    return res.json({ profiles })
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/employees/auto-enrollment`
 * Returns current automated Rolling Enrollment scheduler settings (admin only).
 */
employeesRouter.get('/api/employees/auto-enrollment', requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const settings = await getRollingEnrollmentSettings()
    return res.json(settings)
  } catch (err) {
    return next(err)
  }
})

/**
 * `PUT /api/employees/auto-enrollment`
 * Updates automated Rolling Enrollment scheduler settings and writes an audit event (admin only).
 */
employeesRouter.put('/api/employees/auto-enrollment', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const updated = await saveRollingEnrollmentSettings({
      settings: req.body || {},
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })
    return res.json({ ok: true, ...updated })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/employees/:id/recording`
 * Enables or disables permanent call recording on selected (or all active) CUCM endpoints for an employee (admin only).
 */
employeesRouter.post('/api/employees/:id/recording', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const employeeId = Number(req.params.id)
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      return res.status(400).json({ error: 'Invalid employee ID.' })
    }

    const { endpointIds, enable, recordingProfileUuid, recordingMediaSource } = req.body || {}
    if (typeof enable !== 'boolean') {
      return res.status(400).json({ error: 'Specify enable flag (true or false).' })
    }
    if (enable && (typeof recordingProfileUuid !== 'string' || !recordingProfileUuid.trim())) {
      return res.status(400).json({ error: 'Specify recordingProfileUuid from CUCM 15.' })
    }

    const normalizedEndpointIds = Array.isArray(endpointIds) ? endpointIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0) : null

    const result = await setEmployeeEndpointsRecording({
      employeeId,
      endpointIds: normalizedEndpointIds,
      enable,
      recordingProfileUuid: enable ? recordingProfileUuid.trim() : null,
      recordingMediaSource: Number(recordingMediaSource) || 2,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ ok: true, ...result })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/employees/:id/enroll/start`
 * Temporarily enables CUCM call recording on an employee's lines to begin Rolling Enrollment (admin only).
 */
employeesRouter.post('/api/employees/:id/enroll/start', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Enrollment start is allowed only for administrators.' })
    }

    const employeeId = Number(req.params.id)
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      return res.status(400).json({ error: 'Invalid employee ID.' })
    }

    const { recordingProfileUuid, recordingMediaSource, shadowMode } = req.body || {}
    if (typeof recordingProfileUuid !== 'string' || !recordingProfileUuid.trim()) {
      return res.status(400).json({ error: 'Specify recordingProfileUuid from CUCM 15.' })
    }

    const effectiveShadowMode = shadowMode !== undefined ? Boolean(shadowMode) : true

    const result = await startEmployeeRollingEnrollment({
      employeeId,
      recordingProfileUuid: recordingProfileUuid.trim(),
      recordingMediaSource: Number(recordingMediaSource) || 2,
      shadowMode: effectiveShadowMode,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ ok: true, ...result })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/employees/:id/enroll/stop`
 * Cancels active Rolling Enrollment and restores original CUCM recording settings on overridden endpoints (admin only).
 */
employeesRouter.post('/api/employees/:id/enroll/stop', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Enrollment stop is allowed only for administrators.' })
    }

    const employeeId = Number(req.params.id)
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      return res.status(400).json({ error: 'Invalid employee ID.' })
    }

    const result = await stopEmployeeRollingEnrollment({
      employeeId,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ ok: true, ...result })
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/employees/duplicates`
 * Lists pairs of active enrolled employees with highly similar voiceprints (`>= 0.90`).
 */
employeesRouter.get('/api/employees/duplicates', requireAuth, requireRole('admin', 'supervisor'), async (_req, res, next) => {
  try {
    const duplicates = await findVoiceprintDuplicates()
    return res.json({ duplicates })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/employees/merge`
 * Merges `sourceEmployeeId` into `targetEmployeeId`, combining voiceprints, call history, and endpoints.
 */
employeesRouter.post('/api/employees/merge', requireAuth, requireRole('admin', 'supervisor'), async (req, res, next) => {
  try {
    const sourceEmployeeId = Number(req.body?.sourceEmployeeId)
    const targetEmployeeId = Number(req.body?.targetEmployeeId)

    if (!Number.isInteger(sourceEmployeeId) || sourceEmployeeId <= 0 || !Number.isInteger(targetEmployeeId) || targetEmployeeId <= 0) {
      return res.status(400).json({ error: 'Specify correct numerical sourceEmployeeId and targetEmployeeId.' })
    }

    const result = await mergeEmployeeProfiles({
      sourceEmployeeId,
      targetEmployeeId,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] || null,
    })

    return res.json({ ok: true, ...result })
  } catch (err) {
    return next(err)
  }
})
