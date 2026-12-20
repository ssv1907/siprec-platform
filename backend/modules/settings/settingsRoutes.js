// backend/modules/settings/settingsRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router for AI runtime configuration (Whisper/LLM/biometrics/external ASR),
 * Cisco CME gateway dialplan prefix rules, and custom UI localization dictionary management (`/api/settings/*`).
 */

import { Router } from 'express'
import { mutationRateLimiter, readRateLimiter } from '../../core/rateLimit.js'
import { requireAuth, requireRole } from '../auth/authMiddleware.js'
import { createCmeGateway, deleteCmeGateway, listCmeGateways, updateCmeGateway } from './cmeGatewaysService.js'
import { generateCustomUiLocale, getAiRuntimeSettings, getAvailableAiModels, getCustomUiLocales, updateAiRuntimeSettings } from './settingsService.js'

/** Express router for `/api/settings/*`. */
export const settingsRouter = Router()

/**
 * `GET /api/settings/ai`
 * Returns active AI runtime settings alongside discovered local GGUF/Whisper/Sherpa models and external GPU ASR status.
 */
settingsRouter.get('/api/settings/ai', readRateLimiter, requireAuth, async (_req, res, next) => {
  try {
    const [settings, resources] = await Promise.all([getAiRuntimeSettings(), getAvailableAiModels()])
    return res.json({ settings, ...resources })
  } catch (err) {
    return next(err)
  }
})

/**
 * `PUT /api/settings/ai`
 * Persists updated AI runtime settings (admin only) and returns the refreshed configuration and model inventory.
 */
settingsRouter.put('/api/settings/ai', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const updated = await updateAiRuntimeSettings(req.body || {}, req.user)
    const resources = await getAvailableAiModels()
    return res.json({ settings: updated, ...resources })
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/settings/cme-gateways`
 * Returns all configured Cisco CME / IOS-XE voice gateway dialplan prefix entries.
 */
settingsRouter.get('/api/settings/cme-gateways', readRateLimiter, requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const gateways = await listCmeGateways()
    return res.json({ gateways })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/settings/cme-gateways`
 * Creates a new Cisco CME gateway dialplan prefix mapping (admin only).
 */
settingsRouter.post('/api/settings/cme-gateways', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const gateway = await createCmeGateway(req.body || {}, req.user)
    return res.status(201).json({ gateway })
  } catch (err) {
    return next(err)
  }
})

/**
 * `PUT /api/settings/cme-gateways/:id`
 * Updates an existing Cisco CME gateway dialplan prefix mapping (admin only).
 */
settingsRouter.put('/api/settings/cme-gateways/:id', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const gateway = await updateCmeGateway(req.params.id, req.body || {}, req.user)
    return res.json({ gateway })
  } catch (err) {
    return next(err)
  }
})

/**
 * `DELETE /api/settings/cme-gateways/:id`
 * Deletes a Cisco CME gateway dialplan prefix mapping (admin only).
 */
settingsRouter.delete('/api/settings/cme-gateways/:id', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    await deleteCmeGateway(req.params.id, req.user)
    return res.json({ ok: true })
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/settings/ui-locales`
 * Public endpoint returning all custom LLM-translated UI locale dictionaries for the login screen and app shell.
 */
settingsRouter.get('/api/settings/ui-locales', readRateLimiter, async (_req, res, next) => {
  try {
    const locales = await getCustomUiLocales()
    return res.json({ locales })
  } catch (err) {
    return next(err)
  }
})

/**
 * `POST /api/settings/ui-locales/generate`
 * Translates the base English UI dictionary into a requested target language via Llama and stores the result (admin only).
 */
settingsRouter.post('/api/settings/ui-locales/generate', mutationRateLimiter, requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const result = await generateCustomUiLocale(req.body || {}, req.user)
    return res.json(result)
  } catch (err) {
    return next(err)
  }
})

