// backend/modules/worker/diarizationAligner.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Time-interval alignment utilities pairing Whisper ASR transcript segments
 * with Sherpa-ONNX speaker diarization clusters and resolved participant identities.
 * Detects overlapping speech (`isOverlap`) and low-confidence ASR segments (`isLowConfidence`).
 */

const MIN_CONFIDENT_LOGPROB = -1.0
const MAX_UNATTRIBUTED_GAP_SEC = 10.0
const OVERLAP_MIN_SHARE = 0.15
const OVERLAP_MIN_SEC = 0.3

/** Computes intersection duration (in seconds) between two `[start, end]` intervals. */
function calcOverlapDuration(aStart, aEnd, bStart, bEnd) {
  const start = Math.max(aStart, bStart)
  const end = Math.min(aEnd, bEnd)
  return Math.max(0, end - start)
}

/**
 * Finds the dominant diarized speaker for `[wStart, wEnd]` by cumulative time overlap
 * (falling back to the nearest diarization segment within `MAX_UNATTRIBUTED_GAP_SEC`),
 * and reports whether meaningful simultaneous speech (`distinctSpeakersCount > 1`) occurred.
 */
function resolveBestSpeakerForInterval(wStart, wEnd, diarizedSegments) {
  if (!Array.isArray(diarizedSegments) || diarizedSegments.length === 0) {
    return { spkIdx: null, distinctSpeakersCount: 0 }
  }

  /** @type {Map<number, number>} */
  const overlapBySpeaker = new Map()

  for (const d of diarizedSegments) {
    const overlap = calcOverlapDuration(wStart, wEnd, d.startSec, d.endSec)
    if (overlap > 0) {
      overlapBySpeaker.set(d.speaker, (overlapBySpeaker.get(d.speaker) || 0) + overlap)
    }
  }

  if (overlapBySpeaker.size > 0) {
    const totalSpan = Math.max(wEnd - wStart, Number.EPSILON)
    let bestSpeaker = null
    let bestOverlap = -1
    let secondOverlap = 0
    for (const [speaker, totalOverlap] of overlapBySpeaker.entries()) {
      if (totalOverlap > bestOverlap) {
        secondOverlap = bestOverlap > 0 ? bestOverlap : 0
        bestOverlap = totalOverlap
        bestSpeaker = speaker
      } else if (totalOverlap > secondOverlap) {
        secondOverlap = totalOverlap
      }
    }
    const isMeaningfulOverlap = secondOverlap >= OVERLAP_MIN_SEC && secondOverlap / totalSpan >= OVERLAP_MIN_SHARE
    return { spkIdx: bestSpeaker, distinctSpeakersCount: isMeaningfulOverlap ? 2 : 1 }
  }

  let nearestSeg = null
  let minDistance = Number.POSITIVE_INFINITY

  for (const d of diarizedSegments) {
    let dist = 0
    if (d.startSec > wEnd) {
      dist = d.startSec - wEnd
    } else if (wStart > d.endSec) {
      dist = wStart - d.endSec
    }

    if (dist < minDistance) {
      minDistance = dist
      nearestSeg = d
    }
  }

  if (nearestSeg && minDistance <= MAX_UNATTRIBUTED_GAP_SEC) {
    return { spkIdx: nearestSeg.speaker, distinctSpeakersCount: 1 }
  }
  return { spkIdx: null, distinctSpeakersCount: 0 }
}

/**
 * Aggregates raw diarization intervals by speaker cluster ID, tracking total speech duration,
 * the longest single segment, and all segments per speaker.
 *
 * @param {Array<{ speaker: number, startSec: number, endSec: number, durationSec?: number }>} diarizationSegments
 * @returns {Map<number, { speaker: number, totalSec: number, longestSeg: any, segments: any[] }>}
 */
export function groupSegmentsBySpeaker(diarizationSegments) {
  /** @type {Map<number, { speaker: number, totalSec: number, longestSeg: any, segments: any[] }>} */
  const map = new Map()
  for (const seg of diarizationSegments) {
    const entry = map.get(seg.speaker) || { speaker: seg.speaker, totalSec: 0, longestSeg: seg, segments: [] }
    const dur = Number.isFinite(Number(seg.durationSec)) ? Number(seg.durationSec) : 0
    entry.totalSec = Number((entry.totalSec + dur).toFixed(2))
    entry.segments.push(seg)
    if (dur > (Number.isFinite(Number(entry.longestSeg.durationSec)) ? Number(entry.longestSeg.durationSec) : -1)) {
      entry.longestSeg = seg
    }
    map.set(seg.speaker, entry)
  }
  return map
}

/**
 * Maps Whisper transcript segments onto resolved speaker identities (`speakerIdentityMap`),
 * annotating each segment with `participantId`, `employeeId`, `speakerLabel`, `isOverlap`, and `isLowConfidence`.
 *
 * @param {Array<{ startSec: number, endSec: number, text: string, avgLogprob?: number|null }>} whisperSegments
 * @param {Array<{ speaker: number, startSec: number, endSec: number }>} diarizedSegments
 * @param {Map<number, any>} speakerIdentityMap - Resolved identities keyed by diarization speaker index.
 * @returns {Array<{
 *   segmentIndex: number,
 *   spkIdx: number|null,
 *   participantId: number|string|null,
 *   employeeId: number|string|null,
 *   speakerLabel: string,
 *   startSec: number,
 *   endSec: number,
 *   text: string,
 *   avgLogprob: number|null|undefined,
 *   isOverlap: boolean,
 *   isLowConfidence: boolean
 * }>}
 */
export function alignTranscriptWithSpeakers(whisperSegments, diarizedSegments, speakerIdentityMap) {
  return whisperSegments.map((wSeg, index) => {
    const { spkIdx, distinctSpeakersCount } = resolveBestSpeakerForInterval(wSeg.startSec, wSeg.endSec, diarizedSegments)

    const identity = spkIdx !== null ? speakerIdentityMap.get(spkIdx) || null : null
    const logprob = Number(wSeg.avgLogprob)
    const isLowConfidence = Number.isFinite(logprob) && MIN_CONFIDENT_LOGPROB > logprob

    return {
      segmentIndex: index,
      spkIdx,
      participantId: identity?.participantId || null,
      employeeId: identity?.employeeId || null,
      speakerLabel: identity ? identity.fullName : spkIdx !== null ? `Speaker ${spkIdx + 1}` : 'Speaker not identified',
      startSec: wSeg.startSec,
      endSec: wSeg.endSec,
      text: wSeg.text,
      avgLogprob: wSeg.avgLogprob,
      isOverlap: distinctSpeakersCount > 1,
      isLowConfidence,
    }
  })
}
