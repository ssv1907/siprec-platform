// backend/core/rateLimit.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Centralized Express rate-limiting middleware presets (`express-rate-limit`)
 * tailored for authentication, standard read queries, audio HTTP Range streaming,
 * and heavy mutations / external CUCM AXL / LLM calls.
 */

import { rateLimit } from 'express-rate-limit'

/**
 * Strict rate limiter for `POST /api/auth/login` (15 attempts per 5 minutes per IP).
 * Recognized by GitHub CodeQL as a standard brute-force / DoS sanitizer.
 */
export const loginRateLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 15,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many login attempts from this IP. Please try again later.' },
})

/**
 * Standard rate limiter for authenticated and public read endpoints (300 requests per minute per IP).
 * Allows normal UI table browsing, filtering, and SSE stream reconnects without false positives.
 */
export const readRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down and try again shortly.' },
})

/**
 * Elevated rate limiter for HTTP `Range` audio playback requests (240 requests per minute per IP).
 * Prevents full-disk scraping while allowing rapid scrubbing/seeking inside the audio player.
 */
export const audioRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many audio streaming requests. Please try again shortly.' },
})

/**
 * Restrictive rate limiter for write mutations, user management, CUCM AXL calls,
 * LLM translations, and heavy diagnostics (30 requests per minute per IP).
 */
export const mutationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many modification or administrative requests. Please slow down.' },
})
