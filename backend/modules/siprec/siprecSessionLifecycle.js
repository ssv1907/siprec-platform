// backend/modules/siprec/siprecSessionLifecycle.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Finalization grace timers and shutdown draining for active SIPREC sessions.
 */

import { createLogger } from '../../core/logger.js'
import { finalizeSiprecSession } from './siprecSessionFinalizer.js'

const log = createLogger('SIPREC-REGISTRY')

/** Grace delay (ms) after the last `1on1` leg hangs up before finalizing, allowing delayed re-INVITEs/legs to attach. */
export const ONE_ON_ONE_FINALIZE_GRACE_MS = 5000
/** Grace delay (ms) after the last Ad-Hoc conference leg hangs up before mixing tracks. */
export const ADHOC_FINALIZE_GRACE_MS = 12000

/**
 * Arms the post-hangup grace timer (`ONE_ON_ONE_FINALIZE_GRACE_MS` or `ADHOC_FINALIZE_GRACE_MS`)
 * before evicting `callCtx` and invoking `finalizeSiprecSession`.
 *
 * @param {string} sessionKey
 * @param {any} callCtx
 * @param {(sessionKey: string, callCtx: any) => void} evictCallContext
 * @returns {void}
 */
export function scheduleCallFinalizeWithStore(sessionKey, callCtx, evictCallContext) {
  if (callCtx.orphanLegTimer) {
    clearTimeout(callCtx.orphanLegTimer)
    callCtx.orphanLegTimer = null
  }
  if (callCtx.finalizeTimer) return
  const graceMs = callCtx.callType === 'adhoc' ? ADHOC_FINALIZE_GRACE_MS : ONE_ON_ONE_FINALIZE_GRACE_MS
  callCtx.finalizeTimer = setTimeout(() => {
    callCtx.finalizeTimer = null
    callCtx.finalizing = true
    evictCallContext(sessionKey, callCtx)
    finalizeSiprecSession(callCtx).catch((err) => {
      log.error(`Error finalizing sessionKey=${sessionKey}:`, err)
    })
  }, graceMs)
}

/**
 * Tears down all active SIP dialogs and immediately finalizes every in-flight session
 * during graceful daemon shutdown (`SIGINT`/`SIGTERM`).
 *
 * @param {Iterable<[string, any]>} activeCallEntries
 * @param {(sessionKey: string, callCtx: any) => void} evictCallContext
 * @returns {Promise<void>}
 */
export async function drainAllActiveCallsWithStore(activeCallEntries, evictCallContext) {
  for (const [sessionKey, callCtx] of activeCallEntries) {
    if (callCtx.orphanLegTimer) {
      clearTimeout(callCtx.orphanLegTimer)
      callCtx.orphanLegTimer = null
    }
    if (callCtx.finalizeTimer) {
      clearTimeout(callCtx.finalizeTimer)
      callCtx.finalizeTimer = null
    }
    callCtx.finalizing = true

    for (const leg of callCtx.activeLegs.values()) {
      await leg.uac.destroy().catch(() => {})
      await leg.uas.destroy().catch(() => {})
    }
    callCtx.activeLegs.clear()

    await finalizeSiprecSession(callCtx, { skipFlushDelay: true })
    evictCallContext(sessionKey, callCtx)
  }
}
