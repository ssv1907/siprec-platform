// backend/modules/siprec/cubeDualStreamHandler.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Self-contained SIPREC handler for dual-stream (`m=audio` x2) `INVITE` dialogs
 * originating from Cisco CUBE / IOS-XE Voice Gateways.
 */

import path from 'node:path'
import { createLogger } from '../../core/logger.js'
import { expandCmeExtensionDn, extractGatewayIp } from './cmeGatewayCache.js'
import { getHeaderCaseInsensitive, splitSiprecBody } from './siprecMimeHelper.js'
import { ensureActiveCallPersisted, getOrCreateCallContext, registerLegTrack, removeCallContextIfEmpty, scheduleCallFinalize, startDialogKeepAlive } from './siprecSessionRegistry.js'

const log = createLogger('CUBE-SIPREC')

/**
 * Parses an SDP payload into its session-level header lines and an array of `m=` media sections.
 *
 * @param {string} sdp - Raw SDP string.
 * @returns {{ sessionLines: string[], mediaSections: Array<{ mediaLine: string, lines: string[], label: string }> }}
 */
export function parseSdpMediaSections(sdp) {
  const rawLines = String(sdp || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  /** @type {string[]} */
  const sessionLines = []
  /** @type {Array<{ mediaLine: string, lines: string[], label: string }>} */
  const mediaSections = []
  /** @type {{ mediaLine: string, lines: string[], label: string } | null} */
  let currentMedia = null

  for (const line of rawLines) {
    if (line.startsWith('m=')) {
      currentMedia = { mediaLine: line, lines: [line], label: '' }
      mediaSections.push(currentMedia)
      continue
    }

    if (!currentMedia) {
      sessionLines.push(line)
    } else {
      currentMedia.lines.push(line)
      if (line.startsWith('a=label:')) {
        currentMedia.label = line.slice('a=label:'.length).trim()
      }
    }
  }

  return { sessionLines, mediaSections }
}

/**
 * Checks whether an incoming SDP contains two or more active `m=audio` streams.
 *
 * @param {string} sdp - Raw SDP string.
 * @returns {boolean}
 */
export function isDualStreamAudioSdp(sdp) {
  const { mediaSections } = parseSdpMediaSections(sdp)
  const audioSections = mediaSections.filter((m) => m.mediaLine.startsWith('m=audio '))
  return audioSections.length >= 2
}

/**
 * Checks whether a SIPREC participant represents an internal CME/CUCM extension
 * (either short 2–5 digit DN before prefix expansion, or expanded via `cme_gateways`).
 *
 * @param {{ dn?: string, _wasShortCmeExt?: boolean }} participant
 * @returns {boolean}
 */
function isInternalExtensionParticipant(participant) {
  if (participant?._wasShortCmeExt) return true
  const dn = String(participant?.dn || '').replace(/\D/g, '')
  return dn.length >= 2 && dn.length <= 5
}

/**
 * Expands short internal CME DNs using the gateway IP prefix rule from `cme_gateways`
 * and resolves directional leg mapping (`nearend` = internal employee, `farend` = external party).
 *
 * @param {any} req - Incoming SIP `INVITE` request.
 * @param {string} sipCallId - SIP `Call-ID` header value.
 * @param {any} metadata - Parsed SIPREC XML metadata.
 * @returns {{ normalizedMetadata: any, legRoleByLabel: Map<string, 'nearend'|'farend'>, gatewayIp: string }}
 */
function normalizeCubeCallDirectionAndRoles(req, sipCallId, metadata) {
  const fromHeader = getHeaderCaseInsensitive(req, 'From')
  const gatewayIp = extractGatewayIp(sipCallId, fromHeader)
  const rawParticipants = Array.isArray(metadata?.participants) ? metadata.participants : []
  const streams = Array.isArray(metadata?.streams) ? metadata.streams : []

  const expandedParticipants = rawParticipants.map((p) => {
    const rawDn = String(p.dn || '').trim()
    const expandedDn = expandCmeExtensionDn(rawDn, gatewayIp)
    const wasShortCmeExt = expandedDn !== rawDn
    return {
      ...p,
      dn: expandedDn,
      _wasShortCmeExt: wasShortCmeExt,
    }
  })

  /** @type {Map<string, 'nearend'|'farend'>} */
  const legRoleByLabel = new Map()

  for (const s of streams) {
    const lbl = String(s.label || '').trim()
    if (!lbl) continue
    const sender = expandedParticipants.find((p) => Array.isArray(p.sendStreams) && p.sendStreams.includes(String(s.streamId)))
    if (sender) {
      legRoleByLabel.set(lbl, isInternalExtensionParticipant(sender) ? 'nearend' : 'farend')
    }
  }

  const orderedParticipants = expandedParticipants.map((p, idx) => {
    const isInternal = isInternalExtensionParticipant(p)
    const role = expandedParticipants.length === 2 ? (isInternal ? 'near_end' : 'far_end') : idx === 0 ? 'near_end' : 'far_end'
    const cleanParticipant = { ...p, channelRole: role }
    delete cleanParticipant._wasShortCmeExt
    return cleanParticipant
  })

  return {
    normalizedMetadata: {
      ...metadata,
      participants: orderedParticipants,
    },
    legRoleByLabel,
    gatewayIp,
  }
}

/**
 * Splits a multi-stream SDP offer into individual single-stream SDP offers (`nearend` / `farend`).
 *
 * @param {string} sdp - Multi-stream SDP offer from Cisco CUBE.
 * @param {Map<string, 'nearend'|'farend'>} legRoleByLabel - Resolved stream label to leg role mapping.
 * @returns {Array<{ legLabel: 'nearend'|'farend', streamLabel: string, singleSdp: string }>}
 */
function buildSingleStreamOffers(sdp, legRoleByLabel) {
  const { sessionLines, mediaSections } = parseSdpMediaSections(sdp)
  const audioSections = mediaSections.filter((m) => m.mediaLine.startsWith('m=audio '))

  return audioSections.slice(0, 2).map((section, idx) => {
    const lbl = section.label || String(idx + 1)
    const mappedRole = legRoleByLabel.get(lbl)
    const fallbackRole = lbl === '2' || (lbl !== '1' && idx === 1) ? 'nearend' : 'farend'
    const legLabel = mappedRole || fallbackRole
    const singleSdp = `${[...sessionLines, ...section.lines].join('\r\n')}\r\n`
    return {
      legLabel,
      streamLabel: lbl,
      singleSdp,
    }
  })
}
/**
 * Merges two single-stream SDP answers returned by FreeSWITCH into a dual-stream SDP answer.
 *
 * @param {string} firstFsSdp - SDP answer from the first FreeSWITCH UAC leg.
 * @param {string} secondFsSdp - SDP answer from the second FreeSWITCH UAC leg.
 * @returns {string}
 */
function mergeFsSdpAnswers(firstFsSdp, secondFsSdp) {
  const firstParsed = parseSdpMediaSections(firstFsSdp)
  const secondParsed = parseSdpMediaSections(secondFsSdp)

  const firstAudio = firstParsed.mediaSections.find((m) => m.mediaLine.startsWith('m=audio '))
  const secondAudio = secondParsed.mediaSections.find((m) => m.mediaLine.startsWith('m=audio '))

  if (!firstAudio || !secondAudio) {
    throw new Error('FreeSWITCH SDP answer missing m=audio section during dual-stream merge')
  }

  const firstSessionConn = firstParsed.sessionLines.find((l) => l.startsWith('c='))
  const secondSessionConn = secondParsed.sessionLines.find((l) => l.startsWith('c='))

  const firstMediaLines = firstAudio.lines.some((l) => l.startsWith('c=')) || !firstSessionConn ? firstAudio.lines : [firstAudio.mediaLine, firstSessionConn, ...firstAudio.lines.slice(1)]
  const secondMediaLines = secondAudio.lines.some((l) => l.startsWith('c=')) || !secondSessionConn ? secondAudio.lines : [secondAudio.mediaLine, secondSessionConn, ...secondAudio.lines.slice(1)]

  return `${[...firstParsed.sessionLines, ...firstMediaLines, ...secondMediaLines].join('\r\n')}\r\n`
}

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
      await Promise.all([firstUac.destroy().catch(() => {}), secondUac.destroy().catch(() => {})])
      removeCallContextIfEmpty(sessionKey, callCtx)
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

      await Promise.all([firstUac.connected ? firstUac.destroy().catch(() => {}) : Promise.resolve(), secondUac.connected ? secondUac.destroy().catch(() => {}) : Promise.resolve(), uas && uas.connected ? uas.destroy().catch(() => {}) : Promise.resolve()])

      log.info(`CUBE dual-stream SIPREC terminated (${reason}): sessionKey=${sessionKey}, remaining legs=${callCtx.activeLegs.size}`)

      if (callCtx.activeLegs.size > 0 || callCtx.finalizing) return
      scheduleCallFinalize(sessionKey, callCtx)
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
    for (const uacDialog of createdUacs) {
      if (uacDialog?.connected) {
        await uacDialog.destroy().catch(() => {})
      }
    }
    if (!res.finalResponseSent) {
      res.send(500, 'CUBE Dual-Stream B2BUA Error')
    }
    removeCallContextIfEmpty(sessionKey, callCtx)
  }
}
