// backend/modules/siprec/cubeDualStreamHandler.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Self-contained SIPREC handler for dual-stream (`m=audio` x2) `INVITE` dialogs
 * originating from Cisco CUBE / IOS-XE Voice Gateways.
 */

import path from 'node:path'
import { createLogger } from '../../core/logger.js'
import { extractUserFromUri, getHeaderCaseInsensitive, splitSiprecBody } from './siprecMimeHelper.js'
import { ensureActiveCallPersisted, getOrCreateCallContext, registerLegTrack, removeCallContextIfEmpty, scheduleCallFinalize } from './siprecSessionRegistry.js'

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
 * Extracts normalized digits/user from `X-Original-Caller` header (plain DN or SIP URI).
 *
 * @param {any} req - Incoming SIP request.
 * @returns {string}
 */
function extractOriginalCaller(req) {
  const raw = getHeaderCaseInsensitive(req, 'X-Original-Caller').trim()
  if (!raw) return ''
  if (/^(?:sips?|tel):/i.test(raw) || raw.includes('@')) {
    return extractUserFromUri(raw)
  }
  return raw.replace(/^<|>$/g, '').trim()
}

/**
 * Heuristic check whether a SIPREC participant represents an internal CME/CUCM extension
 * (short 3–5 digit DN) versus an external PSTN/SIP-trunk party.
 *
 * @param {{ dn?: string }} participant
 * @returns {boolean}
 */
function isInternalExtensionParticipant(participant) {
  const dn = String(participant?.dn || '').replace(/\D/g, '')
  return dn.length >= 2 && dn.length <= 5
}

/**
 * Checks whether a participant DN matches `X-Original-Caller` either directly or by `dialplan-pattern` suffix
 * (e.g. `0133334` ending with `334`).
 *
 * @param {string} participantDn
 * @param {string} originalCaller
 * @returns {boolean}
 */
function matchesOriginalCaller(participantDn, originalCaller) {
  const pDigits = String(participantDn || '').replace(/\D/g, '')
  const cDigits = String(originalCaller || '').replace(/\D/g, '')
  if (!pDigits || !cDigits) return false
  if (pDigits === cDigits) return true
  if (pDigits.length >= 3 && cDigits.endsWith(pDigits)) return true
  if (cDigits.length >= 3 && pDigits.endsWith(cDigits)) return true
  return false
}

/**
 * Resolves directional leg mapping (`nearend` = internal employee, `farend` = external party)
 * and reorders `metadata.participants` so `participants.at(0)` is always the true call originator
 * (`caller_dn`) and `participants.at(1)` is the recipient (`callee_dn`).
 *
 * @param {any} req - Incoming SIP `INVITE` request.
 * @param {any} metadata - Parsed SIPREC XML metadata.
 * @returns {{ normalizedMetadata: any, legRoleByLabel: Map<string, 'nearend'|'farend'> }}
 */
function normalizeCubeCallDirectionAndRoles(req, metadata) {
  const originalCaller = extractOriginalCaller(req)
  const rawParticipants = Array.isArray(metadata?.participants) ? metadata.participants : []
  const streams = Array.isArray(metadata?.streams) ? metadata.streams : []

  /** @type {Map<string, 'nearend'|'farend'>} */
  const legRoleByLabel = new Map()

  for (const s of streams) {
    const lbl = String(s.label || '').trim()
    if (!lbl) continue
    const sender = rawParticipants.find((p) => Array.isArray(p.sendStreams) && p.sendStreams.includes(String(s.streamId)))
    if (sender) {
      legRoleByLabel.set(lbl, isInternalExtensionParticipant(sender) ? 'nearend' : 'farend')
    }
  }

  let orderedParticipants = rawParticipants.map((p) => ({ ...p }))

  if (orderedParticipants.length >= 2) {
    const p0 = orderedParticipants.at(0)
    const p1 = orderedParticipants.at(1)
    if (p0 && p1 && originalCaller) {
      const p0Matches = matchesOriginalCaller(p0.dn, originalCaller)
      const p1Matches = matchesOriginalCaller(p1.dn, originalCaller)
      if (!p0Matches && p1Matches) {
        orderedParticipants = [p1, p0, ...orderedParticipants.slice(2)]
      }
      const callerPart = orderedParticipants.at(0)
      if (callerPart && originalCaller.length > String(callerPart.dn || '').length && matchesOriginalCaller(callerPart.dn, originalCaller)) {
        callerPart.dn = originalCaller
      }
    }
  }

  // Align participant channelRole with internal=near_end / external=far_end for DB persistence
  orderedParticipants = orderedParticipants.map((p, idx) => {
    const isInternal = isInternalExtensionParticipant(p)
    const role = orderedParticipants.length === 2 ? (isInternal ? 'near_end' : 'far_end') : idx === 0 ? 'near_end' : 'far_end'
    return { ...p, channelRole: role }
  })

  return {
    normalizedMetadata: {
      ...metadata,
      participants: orderedParticipants,
    },
    legRoleByLabel,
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
 * Normalizes call direction via `X-Original-Caller`, maps internal employee stream to `nearend`
 * and external stream to `farend`, opens two parallel FreeSWITCH UAC recording legs,
 * answers CUBE with a merged dual-stream `200 OK`, and manages `re-INVITE`, `CANCEL`, and `BYE`.
 *
 * @param {Object} params
 * @returns {Promise<void>}
 */
export async function handleCubeDualStreamInvite({ srf, req, res, fsSipTarget, workAudioDir, sipCallId, sdp, metadata, sessionKey, finalWavPath, legStartedAt, isMirrorDuplicate = false }) {
  const { normalizedMetadata, legRoleByLabel } = normalizeCubeCallDirectionAndRoles(req, metadata)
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

    for (const item of establishedLegs) {
      callCtx.activeLegs.set(item.spec.legKey, {
        uas,
        uac: item.uac,
        legLabel: item.spec.legLabel,
        legWavPath: item.spec.legWavPath,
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

    await ensureActiveCallPersisted(callCtx)
    const dirSummary = normalizedMetadata.participants.map((p) => p.dn || p.aor).join(' -> ')
    log.info(`CUBE dual-stream SIPREC established: sessionKey=${sessionKey}, Call-ID=${sipCallId}, direction=[${dirSummary}]`)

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

    uas.on('destroy', () => closeDualStreamDialog('BYE from Cisco CUBE'))
    firstUac.on('destroy', () => closeDualStreamDialog('BYE from FreeSWITCH (leg 1)'))
    secondUac.on('destroy', () => closeDualStreamDialog('BYE from FreeSWITCH (leg 2)'))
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
