// backend/modules/auth/rateLimiter.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory fixed-window rate limiter keyed by arbitrary string identifiers
 * (e.g., `ip:login`), with opportunistic pruning when tracked keys exceed `maxKeys`.
 */

/**
 * Creates an in-memory fixed-window rate limiter instance.
 *
 * @param {Object} [options={}]
 * @param {number} [options.windowMs=60_000] - Window duration in milliseconds.
 * @param {number} [options.maxAttempts=10] - Maximum allowed hits per key within `windowMs`.
 * @param {number} [options.maxKeys=5000] - Map size threshold triggering expired-entry cleanup.
 * @returns {{
 *   check: (key: string) => { allowed: boolean, retryAfterSec: number },
 *   reset: (key: string) => void
 * }}
 */
export function createRateLimiter({ windowMs = 60_000, maxAttempts = 10, maxKeys = 5000 } = {}) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const attempts = new Map()

  function pruneExpired(now) {
    for (const [key, entry] of attempts) {
      if (now > entry.resetAt) {
        attempts.delete(key)
      }
    }
  }

  return {
    /** Records an attempt for `key` and returns whether the request is permitted. */
    check(key) {
      const now = Date.now()
      const entry = attempts.get(key)

      if (!entry || now > entry.resetAt) {
        attempts.set(key, { count: 1, resetAt: now + windowMs })

        // Opportunistically evict stale keys to bound memory growth under high cardinality
        if (attempts.size > maxKeys) {
          pruneExpired(now)
        }
        return { allowed: true, retryAfterSec: 0 }
      }

      entry.count += 1

      if (entry.count > maxAttempts) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        }
      }

      return { allowed: true, retryAfterSec: 0 }
    },

    /** Clears the attempt counter for `key` (typically called after a successful login). */
    reset(key) {
      attempts.delete(key)
    },
  }
}
