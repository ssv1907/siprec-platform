// backend/modules/siprec/cubeDualStreamHandler.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Self-contained SIPREC handler for dual-stream (`m=audio` x2) `INVITE` dialogs
 * originating from Cisco CUBE / IOS-XE Voice Gateways.
 */

import path from 'node:path'
import { createLogger } from '../../core/logger.js'
import { buildSingleStreamOffers, isDualStreamAudioSdp, mergeFsSdpAnswers, normalizeCubeCallDirectionAndRoles, parseSdpMediaSections } from './cubeSdpHelper.js'
import { getHeaderCaseInsensitive, splitSiprecBody } from './siprecMimeHelper.js'
import { destroyDialogWithTimeout, ensureActiveCallPersisted, getOrCreateCallContext, registerLegTrack, removeCallContextIfEmpty, scheduleCallFinalize, startDialogKeepAlive } from './siprecSessionRegistry.js'

export { isDualStreamAudioSdp, parseSdpMediaSections }

const log = createLogger('CUBE-SIPREC')

/**
 * Handles an incoming multi-stream (`m=audio` x2) SIPREC `INVITE` from Cisco CUBE / IOS-XE Gateway.
 *
 * @param {Object} params
 * @returns {Promise<void>}
 */
export async function handleCubeDualStreamInvite({ srf, req, res, fsSipTarget, workAudioDir, sipCallId, sdp, metadata, sessionKey, finalWavPath, legStartedAt, isMirrorDuplicate = false }) {
  const { normalizedMetadata, legRoleByLabel, gatewayIp } = normalizeCubeCallDirectionAndRoles(req, sipCallId, metadata)
  const offers = buildSingleStreamOffers(sdp, legRoleByLabel)

  const firstOffer = offers.at(0)
  const secondOffer = offers.at(1)
  if (!firstOffer || !secondOffer) {
    log.warn(`Expected at least 2 m=audio streams for CUBE handler, got ${offers.length} (Call-ID=${sipCallId})`)
    return res.send(488, 'Insufficient Audio Streams')
  }

  const safeBase = `${legStartedAt.toISOString().replace(/[:.]/g, '-')}_${sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const stamp = Date.now()
  const randSuffix = Math.random().toString(36).slice(2, 7)

  const legSpecs = [
    {
      ...firstOffer,
      legKey: `${firstOffer.legLabel}_${stamp}_${randSuffix}_1`,
      legWavPath: path.join(workAudioDir, `${safeBase}_${firstOffer.legLabel}_${stamp}_1.wav`),
    },
    {
      ...secondOffer,
      legKey: `${secondOffer.legLabel}_${stamp}_${randSuffix}_2`,
      legWavPath: path.join(workAudioDir, `${safeBase}_${secondOffer.legLabel}_${stamp}_2.wav`),
    },
  ]

  const callCtx = getOrCreateCallContext({
    sessionKey,
    metadata: normalizedMetadata,
    finalWavPath,
    startedAt: legStartedAt,
    legLabel: 'dual_stream',
  })

  let callerCanceled = false
  /** @type {any[]} */
  const createdUacs = []

  const onInviteCancel = () => {
    callerCanceled = true
    log.info(`CUBE SIPREC INVITE canceled before answer (Call-ID=${sipCallId}, sessionKey=${sessionKey})`)
    for (const uacDialog of createdUacs) {
      if (uacDialog?.connected) {
        uacDialog.destroy().catch(() => {})
      }
    }
  }
  req.once('cancel', onInviteCancel)

  let uas = null
  try {
    const firstLegSpec = legSpecs.at(0)
    const secondLegSpec = legSpecs.at(1)
    if (!firstLegSpec || !secondLegSpec) {
      throw new Error('Missing dual-stream leg specifications')
    }

    const [firstUac, secondUac] = await Promise.all([
      srf.createUAC(fsSipTarget, {
        localSdp: firstLegSpec.singleSdp,
        headers: {
          'Content-Type': 'application/sdp',
          'X-Wav-Path': firstLegSpec.legWavPath,
          'X-Siprec-Call-Id': `${sipCallId || firstLegSpec.legKey}_1`,
        },
      }),
      srf.createUAC(fsSipTarget, {
        localSdp: secondLegSpec.singleSdp,
        headers: {
          'Content-Type': 'application/sdp',
          'X-Wav-Path': secondLegSpec.legWavPath,
          'X-Siprec-Call-Id': `${sipCallId || secondLegSpec.legKey}_2`,
        },
      }),
    ])
    createdUacs.push(firstUac, secondUac)

    if (callerCanceled) {
      removeCallContextIfEmpty(sessionKey, callCtx)
      await Promise.all([destroyDialogWithTimeout(firstUac), destroyDialogWithTimeout(secondUac)])
      return
    }

    const mergedAnswerSdp = mergeFsSdpAnswers(firstUac.remote.sdp, secondUac.remote.sdp)

    uas = await srf.createUAS(req, res, {
      localSdp: mergedAnswerSdp,
      headers: {
        'Content-Type': 'application/sdp',
      },
    })

    req.removeListener('cancel', onInviteCancel)

    const establishedLegs = [
      { spec: firstLegSpec, uac: firstUac },
      { spec: secondLegSpec, uac: secondUac },
    ]

    let dialogClosed = false
    async function closeDualStreamDialog(reason) {
      if (dialogClosed) return
      dialogClosed = true

      callCtx.lastLegEndedAt = new Date()
      for (const item of establishedLegs) {
        callCtx.activeLegs.delete(item.spec.legKey)
      }

      log.info(`CUBE dual-stream SIPREC terminated (${reason}): sessionKey=${sessionKey}, remaining legs=${callCtx.activeLegs.size}`)

      if (callCtx.activeLegs.size === 0 && !callCtx.finalizing) {
        scheduleCallFinalize(sessionKey, callCtx)
      }

      await Promise.all([firstUac.connected ? destroyDialogWithTimeout(firstUac) : Promise.resolve(), secondUac.connected ? destroyDialogWithTimeout(secondUac) : Promise.resolve(), uas && uas.connected ? destroyDialogWithTimeout(uas) : Promise.resolve()])
    }

    for (const item of establishedLegs) {
      callCtx.activeLegs.set(item.spec.legKey, {
        uas,
        uac: item.uac,
        legLabel: item.spec.legLabel,
        legWavPath: item.spec.legWavPath,
        keepAliveFailures: 0,
        onStaleClose: (reason) => closeDualStreamDialog(reason),
      })
      registerLegTrack(callCtx, {
        legKey: item.spec.legKey,
        legLabel: item.spec.legLabel,
        legWavPath: item.spec.legWavPath,
        legStartedAt,
        metadata: normalizedMetadata,
        isMirrorDuplicate,
      })
    }

    // Attach destroy listeners synchronously before any async DB calls to catch instant forked BYEs
    uas.on('destroy', () => closeDualStreamDialog('BYE from Cisco CUBE'))
    firstUac.on('destroy', () => closeDualStreamDialog('BYE from FreeSWITCH (leg 1)'))
    secondUac.on('destroy', () => closeDualStreamDialog('BYE from FreeSWITCH (leg 2)'))

    uas.on('modify', async (modReq, modRes) => {
      const contentType = getHeaderCaseInsensitive(modReq, 'Content-Type')
      const { sdp: updatedSdp } = splitSiprecBody(modReq.body, contentType)

      if (!updatedSdp) {
        await modRes.send(200).catch(() => {})
        return
      }

      const updatedOffers = buildSingleStreamOffers(updatedSdp, legRoleByLabel)
      const upFirst = updatedOffers.at(0)
      const upSecond = updatedOffers.at(1)

      if (!upFirst || !upSecond) {
        log.warn(`CUBE re-INVITE missing dual m=audio sections (sessionKey=${sessionKey}), acknowledging with current SDP`)
        await modRes.send(200, { body: mergedAnswerSdp, headers: { 'Content-Type': 'application/sdp' } }).catch(() => {})
        return
      }

      try {
        const [ansFirst, ansSecond] = await Promise.all([firstUac.modify(upFirst.singleSdp), secondUac.modify(upSecond.singleSdp)])
        const mergedModAnswer = mergeFsSdpAnswers(ansFirst, ansSecond)
        await modRes.send(200, { body: mergedModAnswer, headers: { 'Content-Type': 'application/sdp' } })
      } catch (modErr) {
        log.warn(`Error renegotiating CUBE re-INVITE for sessionKey=${sessionKey}:`, modErr.message)
        await modRes.send(488).catch(() => {})
      }
    })

    if (!uas.connected || !firstUac.connected || !secondUac.connected) {
      await closeDualStreamDialog('Early BYE during CUBE setup')
      return
    }

    startDialogKeepAlive(sessionKey, callCtx)

    await ensureActiveCallPersisted(callCtx)
    if (dialogClosed) return

    const dirSummary = normalizedMetadata.participants.map((p) => p.dn || p.aor).join(' -> ')
    log.info(`CUBE dual-stream SIPREC established: sessionKey=${sessionKey}, gateway=${gatewayIp || 'unknown'}, Call-ID=${sipCallId}, participants=[${dirSummary}]`)
  } catch (err) {
    req.removeListener('cancel', onInviteCancel)
    log.error(`CUBE dual-stream B2BUA setup error (Call-ID=${sipCallId}, sessionKey=${sessionKey}):`, err)
    if (!res.finalResponseSent) {
      res.send(500, 'CUBE Dual-Stream B2BUA Error')
    }
    removeCallContextIfEmpty(sessionKey, callCtx)
    await Promise.all(createdUacs.filter((uacDialog) => uacDialog?.connected).map((uacDialog) => destroyDialogWithTimeout(uacDialog)))
  }
}
