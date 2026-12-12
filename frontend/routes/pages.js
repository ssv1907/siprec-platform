// frontend/routes/pages.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Frontend SPA shell page router (`frontend/routes/pages.js`).
 * Renders the single-page Eta layout (`views/layouts/main.html`) for all client-side routes
 * so deep links and browser refreshes resolve cleanly without 404 errors.
 */

import { Router } from 'express'

/**
 * Creates an Express router serving the SPA HTML shell across all frontend UI routes.
 *
 * @returns {import('express').Router}
 */
export function createPagesRouter() {
  const router = Router()

  router.get(['/', '/login', '/active', '/archive', '/employees', '/biometrics', '/admin', '/admin/users', '/admin/audit', '/admin/logs'], (_req, res) => {
    res.render('layouts/main.html', {
      appTitle: 'SIPREC AI — Speech Analytics & Biometrics',
      appVersion: '3.0.0- beta',
    })
  })

  return router
}
