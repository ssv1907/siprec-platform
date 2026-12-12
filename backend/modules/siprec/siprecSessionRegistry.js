// backend/modules/siprec/siprecSessionRegistry.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory state registry for active SIPREC calls and conference bridges.
 * Correlates multi-leg `INVITE` dialogs by bridge ID, `x-refci`, `x-sessionid`, or `clusterCallKey`,
 * tracks per-leg WAV files and offsets, manages grace-period finalization timers, and drains sessions on shutdown.
 */

import { createLogger } from '../../core/logger.js'
import { createIncomingSiprecCall } from './siprecQueries.js'
import { ADHOC_FINALIZE_GRACE_MS, ONE_ON_ONE_FINALIZE_GRACE_MS, drainAllActiveCallsWithStore, scheduleCallFinalizeWithStore } from './siprecSessionLifecycle.js'

export { deriveLegLabel, deriveSessionKey } from './siprecCorrelation.js'
export { ADHOC_FINALIZE_GRACE_MS, ONE_ON_ONE_FINALIZE_GRACE_MS }
export { registerLegTrack } from './siprecTrackRecorder.js'

const log = createLogger('SIPREC-REGISTRY')

/** @type {Map<string, any>} */
const activeCalls = new Map()
/** @type {Map<string, any>} */
const activeBridges = new Map()

function evictCallContext(sessionKey, callCtx) {
  activeCalls.delete(sessionKey)
  if (callCtx.bridgeId && activeBridges.get(callCtx.bridgeId) === callCtx) {
    activeBridges.delete(callCtx.bridgeId)
  }
}

/**
 * Looks up an already-active call context matching an incoming `INVITE` by `bridgeId`, `rawSessionKey`,
 * or `clusterCallKey`, flagging mirror BiB duplicate streams on `1on1` calls.
 *
 * @param {Object} metadata - Parsed SIPREC metadata.
 * @param {string} rawSessionKey - Derived session key for the incoming leg.
 * @returns {{ callCtx: any|null, isMirrorDuplicate: boolean }}
 */
export function resolveExistingCallForInvite(metadata, rawSessionKey) {
  if (metadata.bridgeId && activeBridges.has(metadata.bridgeId)) {
    return { callCtx: activeBridges.get(metadata.bridgeId), isMirrorDuplicate: false }
  }

  if (activeCalls.has(rawSessionKey)) {
    return { callCtx: activeCalls.get(rawSessionKey), isMirrorDuplicate: false }
  }

  if (metadata.clusterCallKey) {
    for (const ctx of activeCalls.values()) {
      if (ctx.metadata?.clusterCallKey === metadata.clusterCallKey) {
        // On 1-on-1 calls where both phones fork BiB streams, the second phone's stream is a mirror duplicate
        const isAdHocContext = Boolean(metadata.isAdHoc || metadata.isConference || metadata.bridgeId || ctx.callType === 'adhoc' || ctx.callType === 'conference')
        return { callCtx: ctx, isMirrorDuplicate: !isAdHocContext }
      }
    }
  }

  return { callCtx: null, isMirrorDuplicate: false }
}

/**
 * Retrieves an existing active call context (canceling any pending finalization timer if a delayed leg rejoins)
 * or initializes a new context, upgrading `'1on1'` calls to `'adhoc'`/`'conference'` when needed.
 *
 * @param {Object} params
 * @param {string} params.sessionKey
 * @param {Object} params.metadata
 * @param {string} params.finalWavPath
 * @param {Date} params.startedAt
 * @param {string} params.legLabel
 * @returns {any}
 */
export function getOrCreateCallContext({ sessionKey, metadata, finalWavPath, startedAt, legLabel }) {
  let callCtx = activeCalls.get(sessionKey)
  if (callCtx?.orphanLegTimer) {
    clearTimeout(callCtx.orphanLegTimer)
    callCtx.orphanLegTimer = null
  }
  if (callCtx?.finalizeTimer) {
    clearTimeout(callCtx.finalizeTimer)
    callCtx.finalizeTimer = null
    callCtx.finalizing = false
    log.info(`Delayed leg rejoined: sessionKey=${sessionKey}, leg=${legLabel}`)
  }

  if (!callCtx) {
    callCtx = {
      sessionKey,
      callType: metadata.isAdHoc ? 'adhoc' : metadata.isConference ? 'conference' : '1on1',
      bridgeId: metadata.bridgeId || '',
      metadata,
      finalWavPath,
      startedAt,
      callRowId: null,
      callRowPromise: null,
      activeLegs: new Map(),
      recordedLegFiles: [],
      recordedTracks: [],
      finalizing: false,
      finalizeTimer: null,
      orphanLegTimer: null,
      lastLegEndedAt: null,
    }
    activeCalls.set(sessionKey, callCtx)
  }

  if ((metadata.isAdHoc || metadata.isConference) && callCtx.callType === '1on1') {
    callCtx.callType = metadata.isAdHoc ? 'adhoc' : 'conference'
    log.info(`Call upgraded to Ad-Hoc conference (Conference Bridge): sessionKey=${sessionKey}, bridgeId=${metadata.bridgeId || 'none'}`)
  }

  if (metadata.bridgeId) {
    callCtx.bridgeId = metadata.bridgeId
    activeBridges.set(metadata.bridgeId, callCtx)
  }

  return callCtx
}

/**
 * Evicts `callCtx` from `activeCalls` and `activeBridges` if B2BUA setup failed before any legs or tracks were recorded.
 *
 * @param {string} sessionKey
 * @param {any} callCtx
 * @returns {void}
 */
export function removeCallContextIfEmpty(sessionKey, callCtx) {
  if (callCtx.activeLegs.size === 0 && callCtx.recordedLegFiles.length === 0 && !callCtx.finalizeTimer) {
    if (callCtx.orphanLegTimer) {
      clearTimeout(callCtx.orphanLegTimer)
      callCtx.orphanLegTimer = null
    }
    if (activeCalls.get(sessionKey) === callCtx) {
      activeCalls.delete(sessionKey)
    }
    if (callCtx.bridgeId && activeBridges.get(callCtx.bridgeId) === callCtx) {
      activeBridges.delete(callCtx.bridgeId)
    }
  }
}

/**
 * Ensures a single `'recording'` row is persisted in PostgreSQL for `callCtx`,
 * deduplicating concurrent `INVITE` legs via a shared `callRowPromise`.
 *
 * @param {any} callCtx
 * @returns {Promise<number|null>}
 */
export async function ensureActiveCallPersisted(callCtx) {
  if (!callCtx.callRowPromise) {
    callCtx.callRowPromise = createIncomingSiprecCall({
      sipCallId: callCtx.sessionKey,
      metadata: { ...callCtx.metadata, isAdHoc: callCtx.callType === 'adhoc', isConference: callCtx.callType === 'conference' || callCtx.callType === 'adhoc' },
      cmsDetails: null,
      cmsParticipantsSnapshot: null,
      wavFilePath: callCtx.finalWavPath,
      startedAt: callCtx.startedAt,
    })
      .then((id) => {
        callCtx.callRowId = id
        log.info(`Active call registered in DB: callId=${id}, type=${callCtx.callType}, sessionKey=${callCtx.sessionKey}`)
        return id
      })
      .catch((dbErr) => {
        callCtx.callRowPromise = null
        log.error(`Error creating active call record (${callCtx.sessionKey}):`, dbErr)
        return null
      })
  }
  return callCtx.callRowPromise
}

/**
 * Arms the post-hangup grace timer (`ONE_ON_ONE_FINALIZE_GRACE_MS` or `ADHOC_FINALIZE_GRACE_MS`)
 * before evicting `callCtx` and invoking `finalizeSiprecSession`.
 *
 * @param {string} sessionKey
 * @param {any} callCtx
 * @returns {void}
 */
export function scheduleCallFinalize(sessionKey, callCtx) {
  scheduleCallFinalizeWithStore(sessionKey, callCtx, evictCallContext)
}

/**
 * Returns the number of currently active in-memory SIPREC sessions.
 *
 * @returns {number}
 */
export function getActiveCallsCount() {
  return activeCalls.size
}

/**
 * Tears down all active SIP dialogs and immediately finalizes every in-flight session
 * during graceful daemon shutdown (`SIGINT`/`SIGTERM`).
 *
 * @returns {Promise<void>}
 */
export async function drainAllActiveCallsOnShutdown() {
  return drainAllActiveCallsWithStore(activeCalls.entries(), evictCallContext)
}
