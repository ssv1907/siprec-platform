// backend/modules/siprec/ingest.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview SIPREC SIP signaling daemon (`drachtio-srf`).
 * Accepts incoming SIPREC `INVITE` requests from CUCM, CMS, or Cisco CUBE gateways,
 * routes dual-stream (`m=audio` x2) CUBE offers to `cubeDualStreamHandler`, bridges single-stream
 * legs to FreeSWITCH for WAV recording, handles mid-call `re-INVITE` SDP updates, and triggers
 * call finalization on `BYE`, `CANCEL`, or shutdown.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import Srf from 'drachtio-srf'
import { config } from '../../core/config.js'
import { closePool } from '../../core/db.js'
import { createLogger } from '../../core/logger.js'
import { handleCubeDualStreamInvite, isDualStreamAudioSdp } from './cubeDualStreamHandler.js'
import { getHeaderCaseInsensitive, parseSiprecInvite, splitSiprecBody } from './siprecParser.js'
import { deriveLegLabel, deriveSessionKey, drainAllActiveCallsOnShutdown, ensureActiveCallPersisted, getActiveCallsCount, getOrCreateCallContext, registerLegTrack, removeCallContextIfEmpty, resolveExistingCallForInvite, scheduleCallFinalize } from './siprecSessionRegistry.js'

const log = createLogger('SIPREC-INGEST')
const srf = new Srf()

const FS_SIP_HOST = config.freeswitch.sipHost
const FS_SIP_TARGET = `sip:siprec@${FS_SIP_HOST}:5080`

// Respond to SIP OPTIONS health probes from CUCM SIP trunks / CMS / Cisco CUBE
srf.options((_req, res) => {
  res.send(200, {
    headers: { Accept: 'application/sdp, application/rs-metadata+xml, multipart/mixed' },
  })
})

// Main SIPREC INVITE handler: parse RFC 7865 metadata + SDP and establish B2BUA to FreeSWITCH
srf.invite(async (req, res) => {
  let parsed
  try {
    parsed = parseSiprecInvite(req)
  } catch (err) {
    log.error('Error parsing SIPREC INVITE:', err)
    return res.send(500, 'SIPREC Parse Error')
  }

  const { sipCallId, sdp, metadata } = parsed
  if (!sdp) {
    log.warn(`Incoming INVITE without SDP rejected (Call-ID: ${sipCallId})`)
    return res.send(400, 'Missing SDP in SIPREC INVITE')
  }

  const legStartedAt = new Date()
  const derivedKey = deriveSessionKey(req, metadata, sipCallId)
  const rawSessionKey = derivedKey || (metadata.bridgeId ? `adhoc_${metadata.bridgeId}` : `${sipCallId}_ungrouped`)

  const { callCtx: existingCall, isMirrorDuplicate } = resolveExistingCallForInvite(metadata, rawSessionKey)
  const sessionKey = existingCall ? existingCall.sessionKey : rawSessionKey
  if (existingCall && existingCall.sessionKey !== rawSessionKey) {
    log.info(`Leg joined to session sessionKey=${sessionKey} (original key=${rawSessionKey}, mirror=${isMirrorDuplicate}, bridgeId=${metadata.bridgeId || 'none'})`)
  }

  const safeBase = `${legStartedAt.toISOString().replace(/[:.]/g, '-')}_${sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const finalWavPath = existingCall ? existingCall.finalWavPath : path.join(config.storage.workAudioDir, `${safeBase}.wav`)

  await fs.mkdir(config.storage.workAudioDir, { recursive: true })

  // Delegate dual-stream m=audio SIPREC INVITEs (Cisco CUBE / IOS-XE Gateway) to dedicated handler
  if (isDualStreamAudioSdp(sdp)) {
    const participantsDesc = metadata.participants.map((p) => `${p.dn || p.deviceName}${p.displayName ? ` (${p.displayName})` : ''}`).join(' <-> ')
    log.info(`Incoming dual-stream SIPREC INVITE (CUBE): source=${metadata.sourceSystem}, sessionKey=${sessionKey}, Call-ID=${sipCallId}, participants=[${participantsDesc || 'none'}]`)

    return handleCubeDualStreamInvite({
      srf,
      req,
      res,
      fsSipTarget: FS_SIP_TARGET,
      workAudioDir: config.storage.workAudioDir,
      sipCallId,
      sdp,
      metadata,
      sessionKey,
      finalWavPath,
      legStartedAt,
      isMirrorDuplicate,
    })
  }

  const legLabel = deriveLegLabel(req, metadata)
  const legKey = `${legLabel}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const legWavPath = path.join(config.storage.workAudioDir, `${safeBase}_${legLabel}_${Date.now()}.wav`)

  const participantsDesc = metadata.participants.map((p) => `${p.dn || p.deviceName}${p.displayName ? ` (${p.displayName})` : ''}`).join(' <-> ')
  log.info(`Incoming SIPREC INVITE: source=${metadata.sourceSystem}, adHoc=${metadata.isAdHoc}, mirror=${isMirrorDuplicate}, leg=${legLabel}, sessionKey=${sessionKey}, Call-ID=${sipCallId}, participants=[${participantsDesc || 'none'}]`)

  const callCtx = getOrCreateCallContext({ sessionKey, metadata, finalWavPath, startedAt: legStartedAt, legLabel })

  let dialogs = null
  try {
    dialogs = await srf.createB2BUA(req, res, FS_SIP_TARGET, {
      localSdpA: (sdpFromFs) => sdpFromFs,
      localSdpB: sdp,
      headers: {
        'Content-Type': 'application/sdp',
        'X-Wav-Path': legWavPath,
        'X-Siprec-Call-Id': sipCallId || legKey,
      },
    })
  } catch (err) {
    log.error(`B2BUA connection error with FreeSWITCH (${sipCallId}, leg=${legLabel}):`, err)
    removeCallContextIfEmpty(sessionKey, callCtx)
    return
  }

  const { uas, uac } = dialogs
  callCtx.activeLegs.set(legKey, { uas, uac, legLabel, legWavPath })
  registerLegTrack(callCtx, { legKey, legLabel, legWavPath, legStartedAt, metadata, isMirrorDuplicate })

  let legClosed = false
  async function handleLegClose(reason, peerDialogToDestroy) {
    if (legClosed) return
    legClosed = true

    callCtx.lastLegEndedAt = new Date()
    callCtx.activeLegs.delete(legKey)
    if (peerDialogToDestroy && peerDialogToDestroy.connected) {
      await peerDialogToDestroy.destroy().catch(() => {})
    }
    log.info(`SIPREC leg terminated (${reason}): sessionKey=${sessionKey}, type=${callCtx.callType}, leg=${legLabel}, remaining legs=${callCtx.activeLegs.size}`)

    if (callCtx.activeLegs.size === 1 && callCtx.callType === '1on1' && !callCtx.finalizing && !callCtx.orphanLegTimer) {
      callCtx.orphanLegTimer = setTimeout(() => {
        callCtx.orphanLegTimer = null
        if (callCtx.finalizing || callCtx.activeLegs.size !== 1) return
        log.warn(`Orphaned 1on1 leg timeout: sessionKey=${sessionKey}, forcing teardown`)
        for (const leg of Array.from(callCtx.activeLegs.values())) {
          if (leg.uac?.connected) leg.uac.destroy().catch(() => {})
          if (leg.uas?.connected) leg.uas.destroy().catch(() => {})
        }
      }, 25_000)
      callCtx.orphanLegTimer.unref?.()
    }

    if (callCtx.activeLegs.size > 0 || callCtx.finalizing) return
    scheduleCallFinalize(sessionKey, callCtx)
  }

  // Attach destroy listeners synchronously before any async DB calls to catch instant forked BYEs
  uas.on('destroy', () => handleLegClose('BYE from CUCM/CMS', uac))
  uac.on('destroy', () => handleLegClose('BYE from FreeSWITCH', uas))

  uas.on('modify', async (modReq, modRes) => {
    const contentType = getHeaderCaseInsensitive(modReq, 'Content-Type')
    const { sdp: newSdp } = splitSiprecBody(modReq.body, contentType)
    try {
      if (newSdp) {
        const fsAnswerSdp = await uac.modify(newSdp)
        await modRes.send(200, { body: fsAnswerSdp, headers: { 'Content-Type': 'application/sdp' } })
      } else {
        await modRes.send(200)
      }
    } catch (modErr) {
      log.warn(`Error processing re-INVITE for sessionKey=${sessionKey}:`, modErr.message)
      await modRes.send(488).catch(() => {})
    }
  })

  if (!uas.connected || !uac.connected) {
    await handleLegClose(!uas.connected ? 'Early BYE from CUCM/CMS' : 'Early BYE from FreeSWITCH', !uas.connected ? uac : uas)
    return
  }

  await ensureActiveCallPersisted(callCtx)
  if (legClosed) return

  log.info(`SIPREC leg established: sessionKey=${sessionKey}, type=${callCtx.callType}, leg=${legLabel}, activeLegs=${callCtx.activeLegs.size}`)
})

srf.connect({ host: config.drachtio.host, port: config.drachtio.port, secret: config.drachtio.secret })

srf.on('connect', (err, hostport) => {
  if (err) {
    log.error('Error connecting to drachtio-server:', err)
    return
  }
  log.info(`Connected to drachtio-server: ${hostport}`)
})

srf.on('error', (err) => {
  log.error('Error with drachtio-srf:', err)
})

/** Gracefully finalizes all in-flight calls and closes Drachtio and PostgreSQL connections on process exit. */
async function shutdown(signal) {
  log.info(`Received signal ${signal}, stopping SIPREC service (active calls: ${getActiveCallsCount()})...`)
  try {
    await drainAllActiveCallsOnShutdown()
    srf.disconnect()
    await closePool()
  } catch (err) {
    log.error('Error during SIPREC service shutdown:', err)
  } finally {
    process.exit(0)
  }
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
