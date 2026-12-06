// backend/modules/settings/settingsRoutes.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Express router for AI runtime configuration (Whisper/LLM/biometrics/external ASR)
 * and custom UI localization dictionary management (`/api/settings/*`).
 */

import { Router } from 'express'
import { requireAuth, requireRole } from '../auth/authMiddleware.js'
import { generateCustomUiLocale, getAiRuntimeSettings, getAvailableAiModels, getCustomUiLocales, updateAiRuntimeSettings } from './settingsService.js'

/** Express router for `/api/settings/*`. */
export const settingsRouter = Router()

/**
 * `GET /api/settings/ai`
 * Returns active AI runtime settings alongside discovered local GGUF/Whisper/Sherpa models and external GPU ASR status.
 */
settingsRouter.get('/api/settings/ai', requireAuth, async (_req, res, next) => {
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
settingsRouter.put('/api/settings/ai', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const updated = await updateAiRuntimeSettings(req.body || {}, req.user)
    const resources = await getAvailableAiModels()
    return res.json({ settings: updated, ...resources })
  } catch (err) {
    return next(err)
  }
})

/**
 * `GET /api/settings/ui-locales`
 * Public endpoint returning all custom LLM-translated UI locale dictionaries for the login screen and app shell.
 */
settingsRouter.get('/api/settings/ui-locales', async (_req, res, next) => {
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
settingsRouter.post('/api/settings/ui-locales/generate', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const result = await generateCustomUiLocale(req.body || {}, req.user)
    return res.json(result)
  } catch (err) {
    return next(err)
  }
})
