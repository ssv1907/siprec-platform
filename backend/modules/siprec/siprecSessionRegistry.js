// backend/modules/siprec/siprecSessionRegistry.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory state registry for active SIPREC calls and conference bridges.
 * Correlates multi-leg `INVITE` dialogs by bridge ID, `x-refci`, `x-sessionid`, or `clusterCallKey`,
 * tracks per-leg WAV files and offsets, manages grace-period finalization timers, and drains sessions on shutdown.
 */

import { createLogger } from '../../core/logger.js'
import { createIncomingSiprecCall, promoteCallToAdHoc } from './siprecQueries.js'
import { finalizeSiprecSession } from './siprecSessionFinalizer.js'

const log = createLogger('SIPREC-REGISTRY')

/** Grace delay (ms) after the last `1on1` leg hangs up before finalizing, allowing delayed re-INVITEs/legs to attach. */
export const ONE_ON_ONE_FINALIZE_GRACE_MS = 5000
/** Grace delay (ms) after the last Ad-Hoc conference leg hangs up before mixing tracks. */
export const ADHOC_FINALIZE_GRACE_MS = 12000

/** @type {Map<string, any>} */
const activeCalls = new Map()
/** @type {Map<string, any>} */
const activeBridges = new Map()

function extractFromHeader(req) {
  return req.headers?.from || ''
}

function extractRefci(fromHeader) {
  const m = /x-refci=ci?(\d+)/i.exec(fromHeader || '')
  return m ? m.at(1) : null
}

function extractXSessionId(fromHeader) {
  const m = /x-sessionid=([^;>\s]+)/i.exec(fromHeader || '')
  return m ? m.at(1) : null
}

function extractSipSessionIdFromMetadata(req) {
  const bodyStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '')
  const m = /<sipSessionID>([^<]+)<\/sipSessionID>/i.exec(bodyStr)
  return m ? m.at(1) : null
}

/**
 * Derives the primary session correlation key from Cisco BiB headers (`x-refci`, `x-sessionid`)
 * or RFC 7865 XML `<session>` / `<sipSessionID>` identifiers.
 *
 * @param {Object} req - Incoming SIP `INVITE` request.
 * @param {Object} metadata - Parsed SIPREC metadata.
 * @param {string} sipCallId - SIP `Call-ID` header fallback.
 * @returns {string|null}
 */
export function deriveSessionKey(req, metadata, sipCallId) {
  const fromHeader = extractFromHeader(req)
  const refci = extractRefci(fromHeader)
  const xSessionId = extractXSessionId(fromHeader)
  const sipSessionId = extractSipSessionIdFromMetadata(req)

  log.info(`Group keys: x-refci=${refci}, x-sessionid=${xSessionId}, metadata.sessionId=${metadata.sessionId}, sipSessionID=${sipSessionId}, bridgeId=${metadata.bridgeId || 'none'}, dialogCallId=${sipCallId}`)

  return refci || xSessionId || metadata.sessionId || sipSessionId || null
}

/**
 * Resolves the directional leg label (`'nearend'`, `'farend'`, or fallback) from `From` header markers.
 *
 * @param {Object} req - Incoming SIP `INVITE` request.
 * @param {Object} metadata - Parsed SIPREC metadata.
 * @returns {string}
 */
export function deriveLegLabel(req, metadata) {
  const fromHeader = extractFromHeader(req)
  if (/\bx-nearend\b/i.test(fromHeader)) return 'nearend'
  if (/\bx-farend\b/i.test(fromHeader)) return 'farend'
  return metadata.streamLeg || 'unknown'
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
 * Appends a newly bridged FreeSWITCH WAV track with its relative start offset and owner metadata
 * to `callCtx`, and syncs new conference participants to PostgreSQL if the call row already exists.
 *
 * @param {any} callCtx - Active call context.
 * @param {Object} trackInfo
 * @param {string} trackInfo.legKey
 * @param {string} trackInfo.legLabel
 * @param {string} trackInfo.legWavPath
 * @param {Date} trackInfo.legStartedAt
 * @param {Object} trackInfo.metadata
 * @param {boolean} [trackInfo.isMirrorDuplicate=false]
 * @returns {void}
 */
export function registerLegTrack(callCtx, { legKey, legLabel, legWavPath, legStartedAt, metadata, isMirrorDuplicate = false }) {
  const offsetSec = Number(Math.max(0, (legStartedAt.getTime() - callCtx.startedAt.getTime()) / 1000).toFixed(3))
  const nearParticipant =
    metadata.participants.find(
      (p) =>
        !String(p.displayName || '')
          .toLowerCase()
          .includes('conference bridge') &&
        (p.channelRole === 'near_end' || p.deviceName),
    ) ||
    metadata.participants.find(
      (p) =>
        !String(p.displayName || '')
          .toLowerCase()
          .includes('conference bridge'),
    ) ||
    null

  callCtx.recordedLegFiles.push(legWavPath)
  callCtx.recordedTracks.push({
    legKey,
    legLabel,
    path: legWavPath,
    offsetSec,
    isMirrorDuplicate,
    ownerDn: nearParticipant?.dn || '',
    ownerDeviceName: nearParticipant?.deviceName || '',
    ownerDisplayName: nearParticipant?.displayName || '',
  })

  if ((callCtx.callType === 'adhoc' || callCtx.callType === 'conference') && callCtx.callRowId) {
    promoteCallToAdHoc(callCtx.callRowId, metadata.participants).catch((err) => {
      log.warn(`Error updating Ad-Hoc participants in DB (${callCtx.callRowId}):`, err.message)
    })
  }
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
    activeCalls.delete(sessionKey)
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
  if (callCtx.finalizeTimer) return
  const graceMs = callCtx.callType === 'adhoc' ? ADHOC_FINALIZE_GRACE_MS : ONE_ON_ONE_FINALIZE_GRACE_MS
  callCtx.finalizeTimer = setTimeout(() => {
    callCtx.finalizeTimer = null
    callCtx.finalizing = true
    activeCalls.delete(sessionKey)
    if (callCtx.bridgeId && activeBridges.get(callCtx.bridgeId) === callCtx) {
      activeBridges.delete(callCtx.bridgeId)
    }
    finalizeSiprecSession(callCtx).catch((err) => {
      log.error(`Error finalizing sessionKey=${sessionKey}:`, err)
    })
  }, graceMs)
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
  for (const [sessionKey, callCtx] of activeCalls.entries()) {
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
    activeCalls.delete(sessionKey)
    if (callCtx.bridgeId && activeBridges.get(callCtx.bridgeId) === callCtx) {
      activeBridges.delete(callCtx.bridgeId)
    }
  }
}
