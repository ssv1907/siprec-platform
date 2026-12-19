// backend/modules/siprec/siprecSessionLifecycle.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Finalization grace timers, periodic dialog keep-alive probes,
 * and shutdown draining for active SIPREC sessions.
 */

import { createLogger } from '../../core/logger.js'
import { finalizeSiprecSession } from './siprecSessionFinalizer.js'

const log = createLogger('SIPREC-REGISTRY')

/** Grace delay (ms) after the last `1on1` leg hangs up before finalizing, allowing delayed re-INVITEs/legs to attach. */
export const ONE_ON_ONE_FINALIZE_GRACE_MS = 5000
/** Grace delay (ms) after the last Ad-Hoc conference leg hangs up before mixing tracks. */
export const ADHOC_FINALIZE_GRACE_MS = 12000
/** Periodic SIP `UPDATE` interval (ms) to detect lost `BYE` dialogs without breaking long holds. */
export const DIALOG_KEEPALIVE_INTERVAL_MS = 300000
/** Maximum consecutive `408`/`5xx`/transport failures before tearing down a dialog leg. */
const DIALOG_KEEPALIVE_MAX_FAILURES = 2
/** Timeout (ms) waiting for an in-dialog `UPDATE` response (covers UDP packet loss). */
const DIALOG_KEEPALIVE_TIMEOUT_MS = 10000
/** Maximum time (ms) to wait for `dialog.destroy()` before continuing teardown. */
const DIALOG_DESTROY_TIMEOUT_MS = 2000

/**
 * Attempts `dialog.destroy()` with a bounded timeout so dead TLS/TCP sockets never block cleanup.
 *
 * @param {any} dialog
 * @returns {Promise<void>}
 */
export function destroyDialogWithTimeout(dialog) {
  if (!dialog || typeof dialog.destroy !== 'function') return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), DIALOG_DESTROY_TIMEOUT_MS)
    timer.unref?.()
    Promise.resolve()
      .then(() => dialog.destroy())
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer)
        resolve()
      })
  })
}

/**
 * Sends a single empty in-dialog `UPDATE` (no SDP) with a hard timeout guard.
 *
 * @param {any} uas
 * @returns {Promise<number>} SIP status code
 */
function sendInDialogUpdateProbe(uas) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timeoutId = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('SIP keep-alive timeout'))
    }, DIALOG_KEEPALIVE_TIMEOUT_MS)
    timeoutId.unref?.()

    try {
      const reqPromise = uas.request({ method: 'UPDATE' }, (err, res) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        if (err) {
          reject(err)
          return
        }
        resolve(Number(res?.status || 0))
      })

      if (reqPromise && typeof reqPromise.then === 'function') {
        reqPromise.then(
          (res) => {
            if (settled) return
            settled = true
            clearTimeout(timeoutId)
            resolve(Number(res?.status || 0))
          },
          (err) => {
            if (settled) return
            settled = true
            clearTimeout(timeoutId)
            reject(err)
          },
        )
      }
    } catch (err) {
      if (!settled) {
        settled = true
        clearTimeout(timeoutId)
        reject(err)
      }
    }
  })
}

/**
 * Evicts stale legs via `onStaleClose` first so finalization is never blocked,
 * then sends bounded `destroy()` calls to both FreeSWITCH (`uac`) and CUCM/CUBE (`uas`).
 *
 * @param {string} sessionKey
 * @param {any} callCtx
 * @param {any[]} groupedLegs
 * @param {string} reason
 * @returns {Promise<void>}
 */
async function teardownStaleDialogGroup(sessionKey, callCtx, groupedLegs, reason) {
  log.warn(`Stale SIPREC dialog detected (${reason}): sessionKey=${sessionKey}, affectedLegs=${groupedLegs.length}`)

  for (const leg of groupedLegs) {
    if (typeof leg.onStaleClose === 'function') {
      await Promise.resolve(leg.onStaleClose(reason)).catch((err) => {
        log.error(`Error in onStaleClose for sessionKey=${sessionKey}, leg=${leg.legLabel || 'unknown'}:`, err)
      })
    }
  }

  /** @type {Set<any>} */
  const dialogsToDestroy = new Set()
  for (const leg of groupedLegs) {
    if (leg.uac) dialogsToDestroy.add(leg.uac)
    if (leg.uas) dialogsToDestroy.add(leg.uas)
  }

  await Promise.all(Array.from(dialogsToDestroy).map((dialog) => destroyDialogWithTimeout(dialog)))

  if (callCtx.activeLegs.size === 0 && !callCtx.finalizing) {
    stopDialogKeepAlive(callCtx)
  }
}
/**
 * Runs a single keep-alive sweep across every unique `uas` dialog in `callCtx.activeLegs`.
 *
 * @param {string} sessionKey
 * @param {any} callCtx
 * @returns {Promise<void>}
 */
async function probeSessionDialogs(sessionKey, callCtx) {
  if (!callCtx || callCtx.finalizing || callCtx.activeLegs.size === 0) {
    stopDialogKeepAlive(callCtx)
    return
  }

  /** @type {Map<any, any[]>} */
  const legsByUas = new Map()
  for (const leg of callCtx.activeLegs.values()) {
    if (!leg?.uas) continue
    const group = legsByUas.get(leg.uas)
    if (group) {
      group.push(leg)
    } else {
      legsByUas.set(leg.uas, [leg])
    }
  }

  for (const [uas, groupedLegs] of legsByUas.entries()) {
    if (callCtx.finalizing) return
    const activeSet = new Set(callCtx.activeLegs.values())
    const activeGroup = groupedLegs.filter((leg) => activeSet.has(leg))
    if (activeGroup.length === 0) continue

    if (!uas.connected) {
      await teardownStaleDialogGroup(sessionKey, callCtx, activeGroup, 'Dialog disconnected without BYE (keep-alive)')
      continue
    }

    try {
      const status = await sendInDialogUpdateProbe(uas)
      if (callCtx.finalizing) return

      // 2xx (CUBE/CUCM) and 400 (CUCM rejecting empty UPDATE on a live dialog) both prove the dialog exists remotely
      if ((status >= 200 && status < 300) || status === 400) {
        for (const leg of activeGroup) {
          leg.keepAliveFailures = 0
        }
        continue
      }

      if (status === 481) {
        await teardownStaleDialogGroup(sessionKey, callCtx, activeGroup, 'SIP 481 Call/Transaction Does Not Exist on keep-alive')
        continue
      }

      const nextFailures = Math.max(...activeGroup.map((leg) => Number(leg.keepAliveFailures || 0))) + 1
      for (const leg of activeGroup) {
        leg.keepAliveFailures = nextFailures
      }

      if (nextFailures >= DIALOG_KEEPALIVE_MAX_FAILURES) {
        await teardownStaleDialogGroup(sessionKey, callCtx, activeGroup, `SIP ${status} on keep-alive (${nextFailures} consecutive failures)`)
      } else {
        log.warn(`SIPREC keep-alive returned status=${status} for sessionKey=${sessionKey} (failure ${nextFailures}/${DIALOG_KEEPALIVE_MAX_FAILURES})`)
      }
    } catch (err) {
      if (callCtx.finalizing) return
      if (!uas.connected) {
        await teardownStaleDialogGroup(sessionKey, callCtx, activeGroup, 'Dialog closed during keep-alive check')
        continue
      }

      const nextFailures = Math.max(...activeGroup.map((leg) => Number(leg.keepAliveFailures || 0))) + 1
      for (const leg of activeGroup) {
        leg.keepAliveFailures = nextFailures
      }

      if (nextFailures >= DIALOG_KEEPALIVE_MAX_FAILURES) {
        await teardownStaleDialogGroup(sessionKey, callCtx, activeGroup, `Keep-alive transport/timeout error after ${nextFailures} attempts: ${err?.message || err}`)
      } else {
        log.warn(`SIPREC keep-alive failed for sessionKey=${sessionKey} (failure ${nextFailures}/${DIALOG_KEEPALIVE_MAX_FAILURES}): ${err?.message || err}`)
      }
    }
  }
}

/**
 * Starts a single periodic 5-minute `UPDATE` keep-alive timer on `callCtx` if not already armed.
 *
 * @param {string} sessionKey
 * @param {any} callCtx
 * @returns {void}
 */
export function startDialogKeepAlive(sessionKey, callCtx) {
  if (!callCtx || callCtx.finalizing || callCtx.keepAliveTimer) return
  callCtx.keepAliveTimer = setInterval(() => {
    probeSessionDialogs(sessionKey, callCtx).catch((err) => {
      log.error(`Unexpected error in dialog keep-alive for sessionKey=${sessionKey}:`, err)
    })
  }, DIALOG_KEEPALIVE_INTERVAL_MS)
  callCtx.keepAliveTimer.unref?.()
}

/**
 * Stops and clears the periodic `UPDATE` keep-alive timer on `callCtx`.
 *
 * @param {any} callCtx
 * @returns {void}
 */
export function stopDialogKeepAlive(callCtx) {
  if (!callCtx?.keepAliveTimer) return
  clearInterval(callCtx.keepAliveTimer)
  callCtx.keepAliveTimer = null
}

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
  stopDialogKeepAlive(callCtx)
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
    stopDialogKeepAlive(callCtx)
    if (callCtx.finalizeTimer) {
      clearTimeout(callCtx.finalizeTimer)
      callCtx.finalizeTimer = null
    }
    callCtx.finalizing = true

    for (const leg of callCtx.activeLegs.values()) {
      await Promise.all([destroyDialogWithTimeout(leg.uac), destroyDialogWithTimeout(leg.uas)])
    }
    callCtx.activeLegs.clear()

    await finalizeSiprecSession(callCtx, { skipFlushDelay: true })
    evictCallContext(sessionKey, callCtx)
  }
}
