// backend/modules/biometrics/speakerMatcher.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Per-channel speaker attribution and Rolling Enrollment coordinator.
 * Pairs diarized speech clusters (`speakerStats`) with SIPREC/CUCM line participants,
 * extracts voice embeddings via Sherpa-ONNX, updates enrollment voiceprints when gates pass,
 * and resolves final speaker identities.
 */

import { createLogger } from '../../core/logger.js'
import { extractVoiceEmbeddingWithMetrics } from '../../integrations/sherpa-engine.js'
import { isBiometricsEnabled } from '../settings/settingsService.js'
import { DEFAULT_MATCH_SIMILARITY_THRESHOLD, identifySpeakerByEmbedding, OVERRIDE_CUCM_OWNER_SIMILARITY_THRESHOLD, THRESHOLDS_VERSION, updateRollingEnrollment } from './biometricsCore.js'
import { buildBaselineIdentity, canEnroll, formatAmbiguousHint, formatLineOwnerHint } from './speakerIdentityHelpers.js'

const log = createLogger('SPEAKER-MATCHER')

/** Picks the next unassigned participant on the channel, preferring rows bound to an `employee_id`. */
function pickLineParticipant(eligibleParticipants, usedParticipantIds) {
  return (
    eligibleParticipants.find((p) => !usedParticipantIds.has(p.id) && p.employee_id) ||
    eligibleParticipants.find((p) => !usedParticipantIds.has(p.id)) ||
    null
  )
}
/**
 * Resolves identities for all diarized speakers on a single audio channel (`near_end`, `far_end`, or `mixed`).
 * Processes speakers in descending order of speech duration so the dominant talker claims the primary line participant.
 *
 * @param {Map<number, any>} speakerStats - Per-speaker diarization stats (`{ totalSec, segments, longestSeg }`).
 * @param {string} channelWavPath - Path to the 16kHz mono PCM WAV file for this channel.
 * @param {string} _tempDir - Reserved temporary directory path (unused).
 * @param {Object[]} [channelParticipants=[]] - SIPREC/DB participant records associated with this call/channel.
 * @param {Object} [options={}]
 * @param {boolean} [options.allowEnrollment=true] - Whether Rolling Enrollment updates are permitted on this channel.
 * @param {string} [options.fallbackLineLabel=''] - Fallback DN or label when no participant record matches.
 * @param {string|null} [options.channelRole=null] - Channel role (`'near_end'`, `'far_end'`, or `'mixed'`).
 * @param {number} [options.sampleRate=8000] - Source telephony stream sample rate in Hz.
 * @param {string} [options.codec='g711'] - Source telephony codec identifier.
 * @returns {Promise<Map<number, any>>}
 */

export async function identifyAndEnrollCallSpeakers(speakerStats, channelWavPath, _tempDir, channelParticipants = [], options = {}) {
  const { allowEnrollment = true, fallbackLineLabel = '', channelRole = null, sampleRate = 8000, codec = 'g711' } = options
  /** @type {Map<number, Object>} */
  const speakerIdentityMap = new Map()
  const usedParticipantIds = new Set()
  const unknownCounterRef = { value: 0 }

  let eligibleParticipants = channelParticipants
  if (channelRole) {
    const byRole = channelParticipants.filter((p) => p.channel_role === channelRole)
    if (byRole.length > 0) {
      eligibleParticipants = byRole
    }
  }

  // Assign the dominant speaker (highest total speech time) to the bound line owner first
  const sortedSpeakers = Array.from(speakerStats.entries()).sort((a, b) => (b.at(1)?.totalSec || 0) - (a.at(1)?.totalSec || 0))

  const biometricsActive = await isBiometricsEnabled()
  if (!biometricsActive) {
    for (const [spkIdx, info] of sortedSpeakers) {
      const lineParticipant = pickLineParticipant(eligibleParticipants, usedParticipantIds)
      if (lineParticipant) usedParticipantIds.add(lineParticipant.id)
      const baseline = buildBaselineIdentity(lineParticipant, info.totalSec, spkIdx, fallbackLineLabel, unknownCounterRef)
      speakerIdentityMap.set(spkIdx, { ...baseline, fallbackIdentity: baseline })
    }
    return speakerIdentityMap
  }

  for (const [spkIdx, info] of sortedSpeakers) {
    const lineParticipant = pickLineParticipant(eligibleParticipants, usedParticipantIds)
    if (lineParticipant) usedParticipantIds.add(lineParticipant.id)

    const baselineIdentity = buildBaselineIdentity(lineParticipant, info.totalSec, spkIdx, fallbackLineLabel, unknownCounterRef)
    const hasCucmEmployeeOwner = Boolean(lineParticipant && lineParticipant.employee_id)
    const effectiveChannelRole = channelRole || lineParticipant?.channel_role || null
    const isShadowEmployee = Boolean(lineParticipant?.is_shadow_enroll) || String(lineParticipant?.enrollment_status || '') === 'enrolling'

    const segmentsList = Array.isArray(info.segments) && info.segments.length > 0 ? info.segments : info.longestSeg ? [info.longestSeg] : []
    const extractionMode = effectiveChannelRole === 'near_end' && lineParticipant?.enrollment_status === 'enrolling' ? 'enrollment' : 'search'

    let extracted = null
    try {
      extracted = await extractVoiceEmbeddingWithMetrics(channelWavPath, segmentsList, {
        mode: extractionMode,
        maxSpeechSec: 45.0,
        domainSampleRate: sampleRate,
        domainCodec: codec,
      })
    } catch (embErr) {
      log.warn(`Voice embedding for speaker ${spkIdx} not extracted (${THRESHOLDS_VERSION}):`, embErr?.message || embErr)
    }

    const emb = extracted?.embedding || null
    const enrollGate = canEnroll(extracted, {
      channelRole: effectiveChannelRole,
      allowEnrollment: Boolean(allowEnrollment),
      employeeId: lineParticipant?.employee_id || null,
      hasConfirmedDbBinding: Boolean(lineParticipant?.has_db_endpoint_binding),
      isInactiveEmployee: lineParticipant?.employee_is_active === false,
      enrollmentStatus: String(lineParticipant?.enrollment_status || ''),
    })

    if (enrollGate.ok && emb) {
      try {
        await updateRollingEnrollment(lineParticipant.employee_id, emb, extracted.cleanDurationSec, {
          intraConsistency: extracted.intraConsistency,
          sampleRate,
          codec,
        })
      } catch (enrollErr) {
        log.warn(`Rolling enrollment failed for employeeId=${lineParticipant.employee_id} (${THRESHOLDS_VERSION}):`, enrollErr?.message || enrollErr)
      }
    } else if (effectiveChannelRole === 'near_end' && lineParticipant?.enrollment_status === 'enrolling') {
      log.info(`Enrollment skipped for employeeId=${lineParticipant.employee_id} (${THRESHOLDS_VERSION}): reason=${enrollGate.reason}`)
    }

    // Shadow-enrolling employees keep their CUCM baseline identity until voiceprint enrollment completes
    if (isShadowEmployee) {
      speakerIdentityMap.set(spkIdx, { ...baselineIdentity, fallbackIdentity: baselineIdentity })
      continue
    }

    const requiredThreshold = hasCucmEmployeeOwner ? OVERRIDE_CUCM_OWNER_SIMILARITY_THRESHOLD : DEFAULT_MATCH_SIMILARITY_THRESHOLD
    const requiredMargin = hasCucmEmployeeOwner ? 0.06 : 0.05

    let biometricMatch = null
    /** @type {any[]} */
    let ambiguousCandidates = []

    if (emb) {
      try {
        const identified = await identifySpeakerByEmbedding(emb, {
          minSimilarity: requiredThreshold,
          minMargin: requiredMargin,
          callQuality: Number(extracted?.intraConsistency || 0),
          sampleRate,
          codec,
        })
        biometricMatch = identified.match
        ambiguousCandidates = identified.ambiguousCandidates || []
        if (biometricMatch) {
          log.info(`Biometric match (${THRESHOLDS_VERSION}): spk=${spkIdx}, matchedEmployeeId=${biometricMatch.employeeId}, sim=${biometricMatch.similarity}, effThreshold=${identified.effectiveThreshold}, vpVersion=${biometricMatch.voiceprintThresholdsVersion}`)
        }
      } catch (idErr) {
        log.warn(`Biometric identification for speaker ${spkIdx} failed (${THRESHOLDS_VERSION}):`, idErr?.message || idErr)
      }
    }

    if (biometricMatch) {
      const sameAsOwner = hasCucmEmployeeOwner && biometricMatch.employeeId === lineParticipant.employee_id
      // Do not override a CUCM-bound line owner with another employee; retain baseline identity with owner hint
      if (!sameAsOwner && hasCucmEmployeeOwner) {
        speakerIdentityMap.set(spkIdx, {
          ...baselineIdentity,
          metaLabel: formatLineOwnerHint(lineParticipant) || baselineIdentity.metaLabel,
          fallbackIdentity: baselineIdentity,
        })
        continue
      }

      speakerIdentityMap.set(spkIdx, {
        participantId: sameAsOwner ? lineParticipant.id : null,
        employeeId: biometricMatch.employeeId,
        fullName: biometricMatch.fullName,
        isFormerEmployee: biometricMatch.isFormerEmployee,
        identificationSrc: sameAsOwner ? 'cucm_biometrics_confirmed' : 'biometrics',
        similarity: biometricMatch.similarity,
        speechDurationSec: info.totalSec,
        metaLabel: null,
        fallbackIdentity: baselineIdentity,
      })
      continue
    }

    const combinedMeta = [hasCucmEmployeeOwner ? formatLineOwnerHint(lineParticipant) : '', formatAmbiguousHint(ambiguousCandidates)].filter(Boolean).join(' | ') || null
    speakerIdentityMap.set(spkIdx, {
      ...baselineIdentity,
      metaLabel: combinedMeta || baselineIdentity.metaLabel,
      fallbackIdentity: baselineIdentity,
    })
  }

  return speakerIdentityMap
}
