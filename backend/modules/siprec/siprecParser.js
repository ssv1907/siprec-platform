// backend/modules/siprec/siprecParser.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview SIPREC `INVITE` and RFC 7865 `application/rs-metadata+xml` parser.
 * Combines XML session/participant/stream associations with proprietary Cisco BiB `From` header
 * parameters and CUCM bridge classification to produce normalized call session metadata.
 */

import { createLogger } from '../../core/logger.js'
import { parseCiscoBibFromHeader } from './ciscoBibParser.js'
import { classifyConferenceByCucmDevice } from './cucmBridgeCache.js'
import { extractExtensionData, extractUserFromUri, getHeaderCaseInsensitive, splitSiprecBody } from './siprecMimeHelper.js'
import { createXmlParser, toArray } from './xmlHelper.js'

export { getHeaderCaseInsensitive, splitSiprecBody }

const log = createLogger('SIPREC-PARSER')
const xmlParser = createXmlParser()

function normalizeStreamLeg(value) {
  const v = String(value || '').toLowerCase()
  if (v === 'nearend' || v === 'near_end' || v === 'near') return 'near_end'
  if (v === 'farend' || v === 'far_end' || v === 'far') return 'far_end'
  return v
}

/** Resolves `'near_end'` or `'far_end'` channel role for a participant from explicit role or stream label/index. */
function resolveParticipantChannelRole(participant, streams) {
  const explicitRole = String(participant.role || '').toLowerCase()

  if (explicitRole === 'nearend' || explicitRole === 'near_end') return 'near_end'
  if (explicitRole === 'farend' || explicitRole === 'far_end') return 'far_end'

  const sendIds = Array.isArray(participant.sendStreams) ? participant.sendStreams : []
  if (sendIds.length > 0 && Array.isArray(streams) && streams.length > 0) {
    for (const sid of sendIds) {
      const streamIdx = streams.findIndex((s) => String(s.streamId) === String(sid))
      if (streamIdx !== -1) {
        const stream = streams.at(streamIdx)
        const lbl = String(stream?.label || '').trim()
        if (lbl === '1' || lbl.toLowerCase().includes('near')) return 'near_end'
        if (lbl === '2' || lbl.toLowerCase().includes('far')) return 'far_end'
        if (streamIdx === 0) return 'near_end'
        if (streamIdx === 1) return 'far_end'
      }
    }
  }

  return ''
}

function detectAdHocBridge(participants) {
  for (const p of participants) {
    const nameLower = String(p.displayName || '').toLowerCase()
    const dn = String(p.dn || '').trim()
    if (p.isFocus || nameLower.includes('conference bridge')) {
      return { isAdHoc: true, bridgeId: dn || '' }
    }
  }
  return { isAdHoc: false, bridgeId: '' }
}

/**
 * Parses an RFC 7865 `application/rs-metadata+xml` document into normalized session, stream,
 * and participant metadata, detecting whether the source is CUCM, CUCM Ad-Hoc Bridge, or CMS.
 *
 * @param {string} metadataXml - Raw XML body from the `application/rs-metadata+xml` MIME part.
 * @returns {{
 *   sourceSystem: 'cucm'|'cms',
 *   isAdHoc: boolean,
 *   isConference?: boolean,
 *   bridgeId: string,
 *   sessionId: string,
 *   groupId: string,
 *   streamLeg: string,
 *   clusterCallKey: string,
 *   cmsCallId: string,
 *   cmsSpaceUri: string,
 *   callCorrelator: string,
 *   participants: Array<{
 *     participantId: string,
 *     aor: string,
 *     dn: string,
 *     displayName: string,
 *     deviceName: string,
 *     isFocus: boolean,
 *     sendStreams: string[],
 *     recvStreams: string[],
 *     channelRole: string
 *   }>,
 *   streams: Array<{ streamId: string, sessionId: string, label: string, mode: string }>,
 *   rawXml: string
 * }}
 */
export function parseSiprecMetadata(metadataXml) {
  if (!metadataXml || !metadataXml.trim()) {
    return { sourceSystem: 'cucm', isAdHoc: false, bridgeId: '', sessionId: '', groupId: '', streamLeg: '', clusterCallKey: '', cmsCallId: '', cmsSpaceUri: '', callCorrelator: '', participants: [], streams: [], rawXml: '' }
  }

  const parsed = xmlParser.parse(metadataXml)
  const recording = parsed?.recording || {}

  const primarySession = toArray(recording.session).at(0) || {}
  const sessionId = primarySession['@_session_id'] || primarySession['@_id'] || ''

  const primaryGroup = toArray(recording.group).at(0) || {}
  const groupId = primaryGroup['@_group_id'] || primaryGroup['@_id'] || ''

  const rootExt = extractExtensionData(recording.extensiondata || primarySession.extensiondata)

  const streams = toArray(recording.stream).map((s) => ({
    streamId: s['@_stream_id'] || s['@_id'] || '',
    sessionId: s['@_session_id'] || sessionId,
    label: s.label !== undefined ? String(s.label) : '',
    mode: s.mode || '',
  }))

  // Map RFC 7865 <participantstreamassoc> send/recv elements by participant ID
  /** @type {Map<string, string[]>} */
  const assocSendByParticipant = new Map()
  /** @type {Map<string, string[]>} */
  const assocRecvByParticipant = new Map()
  for (const assoc of toArray(recording.participantstreamassoc)) {
    const pid = assoc['@_participant_id'] || assoc['@_id'] || ''
    if (!pid) continue
    const sends = toArray(assoc.send)
      .map((item) => (typeof item === 'object' ? item['#text'] || item['@_stream_id'] || '' : String(item)))
      .filter(Boolean)
    const recvs = toArray(assoc.recv)
      .map((item) => (typeof item === 'object' ? item['#text'] || item['@_stream_id'] || '' : String(item)))
      .filter(Boolean)
    if (sends.length > 0) assocSendByParticipant.set(String(pid), sends)
    if (recvs.length > 0) assocRecvByParticipant.set(String(pid), recvs)
  }

  const participants = toArray(recording.participant).map((p) => {
    const participantId = p['@_participant_id'] || p['@_id'] || ''
    const primaryNameId = toArray(p.nameID).at(0) || {}
    const aor = typeof primaryNameId === 'string' ? primaryNameId : primaryNameId['@_aor'] || primaryNameId['#text'] || ''
    const displayName = typeof primaryNameId === 'object' && primaryNameId.name ? (typeof primaryNameId.name === 'object' ? primaryNameId.name['#text'] || '' : String(primaryNameId.name)) : ''
    const pExt = extractExtensionData(p.extensiondata)

    const inlineSends = toArray(p.send)
      .map((item) => (typeof item === 'object' ? item['#text'] || item['@_stream_id'] || '' : String(item)))
      .filter(Boolean)
    const inlineRecvs = toArray(p.recv)
      .map((item) => (typeof item === 'object' ? item['#text'] || item['@_stream_id'] || '' : String(item)))
      .filter(Boolean)

    const mergedSends = Array.from(new Set([...inlineSends, ...(assocSendByParticipant.get(String(participantId)) || [])]))
    const mergedRecvs = Array.from(new Set([...inlineRecvs, ...(assocRecvByParticipant.get(String(participantId)) || [])]))

    const item = {
      participantId,
      aor: String(aor || '').trim(),
      dn: extractUserFromUri(aor),
      displayName: String(displayName || '').trim(),
      deviceName: pExt.deviceName || '',
      isFocus: Boolean(pExt.isFocus),
      sendStreams: mergedSends,
      recvStreams: mergedRecvs,
      channelRole: '',
    }
    item.channelRole = resolveParticipantChannelRole(item, streams)
    return item
  })

  const adHocInfo = detectAdHocBridge(participants)
  const lowerXml = metadataXml.toLowerCase()
  const isCms = !adHocInfo.isAdHoc && (Boolean(rootExt.cmsCallId || rootExt.callCorrelator) || lowerXml.includes('cisco meeting server') || lowerXml.includes('acano') || lowerXml.includes('cospace'))

  return {
    sourceSystem: isCms ? 'cms' : 'cucm',
    isAdHoc: adHocInfo.isAdHoc,
    isConference: Boolean(adHocInfo.isAdHoc || isCms),
    bridgeId: adHocInfo.bridgeId,
    sessionId,
    groupId,
    streamLeg: '',
    clusterCallKey: '',
    cmsCallId: rootExt.cmsCallId || '',
    cmsSpaceUri: rootExt.cmsSpaceUri || '',
    callCorrelator: rootExt.callCorrelator || '',
    participants,
    streams,
    rawXml: metadataXml,
  }
}

/**
 * Parses an incoming SIPREC `INVITE` request, extracting SDP, XML `rs-metadata`,
 * and Cisco BiB `From`/`Remote-Party-ID` header parameters (falling back to BiB participants
 * when XML participant elements are omitted by CUCM).
 *
 * @param {{ body?: string, headers?: Record<string, any>, get?: (name: string) => any }} req - Incoming Drachtio SIP request.
 * @returns {{
 *   sipCallId: string,
 *   fromUri: string,
 *   toUri: string,
 *   sdp: string,
 *   metadata: ReturnType<typeof parseSiprecMetadata>
 * }}
 */
export function parseSiprecInvite(req) {
  const sipCallId = getHeaderCaseInsensitive(req, 'Call-ID')
  const contentType = getHeaderCaseInsensitive(req, 'Content-Type')
  const fromHeader = getHeaderCaseInsensitive(req, 'From')
  const remotePartyIdHeader = getHeaderCaseInsensitive(req, 'Remote-Party-ID')
  const { sdp, metadataXml } = splitSiprecBody(req.body, contentType)
  const metadata = parseSiprecMetadata(metadataXml)

  const bibInfo = parseCiscoBibFromHeader(fromHeader, remotePartyIdHeader)
  if (bibInfo) {
    if (Array.isArray(bibInfo.warnings) && bibInfo.warnings.length > 0) {
      log.warn(`Incomplete Cisco BIB fields in From (Call-ID=${sipCallId}): ${bibInfo.warnings.join('; ')} | From=${fromHeader}`)
    }

    metadata.sourceSystem = 'cucm'
    metadata.streamLeg = normalizeStreamLeg(bibInfo.streamLeg)
    if (bibInfo.xSessionId && !metadata.sessionId) metadata.sessionId = bibInfo.xSessionId
    if (bibInfo.clusterCallKey) metadata.clusterCallKey = bibInfo.clusterCallKey
    const refciNormalized = bibInfo.refCi ? String(bibInfo.refCi).replace(/^ci/i, '') : ''
    if (refciNormalized && !metadata.groupId) metadata.groupId = refciNormalized

    // Classify isfocus calls as CUCM Ad-Hoc bridge vs CMS/scheduled conference via cached device inventory
    if (bibInfo.isFocus) {
      const classified = classifyConferenceByCucmDevice(bibInfo.farDevice, bibInfo.farAddr)
      metadata.isConference = true
      metadata.isAdHoc = classified.callType === 'adhoc'
      metadata.sourceSystem = classified.sourceSystem
      if (!metadata.bridgeId) {
        metadata.bridgeId = bibInfo.farAddr ? `${bibInfo.farDevice || 'bridge'}_${bibInfo.farAddr}` : bibInfo.xSessionId || ''
      }
      if (!metadata.cmsSpaceUri && (bibInfo.farDevice || bibInfo.farAddr)) {
        metadata.cmsSpaceUri = bibInfo.farDevice && bibInfo.farAddr ? `${bibInfo.farDevice} (${bibInfo.farAddr})` : bibInfo.farDevice || bibInfo.farAddr
      }
      log.info(`Conference on isFocus (Call-ID=${sipCallId}): type=${classified.callType}, model=${classified.matchedDevice?.modelName || 'fallback'}, bridgeId=${metadata.bridgeId}`)
    }

    if (metadata.participants.length === 0 && bibInfo.participants.length > 0) {
      metadata.participants = bibInfo.participants.map((bp) => ({
        ...bp,
        isFocus: false,
        channelRole: resolveParticipantChannelRole(bp, metadata.streams),
      }))
      const bibAdHoc = detectAdHocBridge(metadata.participants)
      if (bibAdHoc.isAdHoc) {
        metadata.isAdHoc = true
        if (bibAdHoc.bridgeId && !metadata.bridgeId) metadata.bridgeId = bibAdHoc.bridgeId
      }
    }
  } else if (!metadataXml || !metadataXml.trim()) {
    log.warn(`Incoming SIPREC INVITE without XML rs-metadata and without Cisco BIB parameters in From (Call-ID=${sipCallId}): Content-Type=${contentType || '-'}, From=${fromHeader || '-'}`)
  }

  if (metadata.participants.length === 0) {
    log.warn(`Failed to extract any participants from SIPREC INVITE (Call-ID=${sipCallId}): From=${fromHeader || '-'}`)
  }

  return {
    sipCallId,
    fromUri: fromHeader,
    toUri: getHeaderCaseInsensitive(req, 'To'),
    sdp,
    metadata,
  }
}
