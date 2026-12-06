// backend/modules/worker/workerResultsQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Transactional PostgreSQL persistence for completed AI worker jobs.
 * Handles both ultra-short calls skipped prior to AI inference (`completeShortCallJob`)
 * and full analysis writes (`saveCompletedCallAnalysis`) updating `call_participants`,
 * `transcript_segments`, `calls`, and `processing_jobs`.
 */

import { withTransaction } from '../../core/db.js'

/** Truncates string values to `maxLen` characters with an ellipsis suffix to fit DB column limits. */
function clipStr(val, maxLen = 240) {
  if (val === null || val === undefined) return null
  const str = String(val)
  return str.length > maxLen ? `${str.slice(0, maxLen - 3)}...` : str
}

/**
 * Marks a short call (`< 1.0s`) and its `processing_jobs` entry as `'completed'` without AI transcripts.
 *
 * @param {Object} params
 * @param {string|number} params.jobId - `processing_jobs.id`.
 * @param {string|number} params.callId - `calls.id`.
 * @param {number} params.durationSec - Probed audio duration in seconds.
 * @param {number|null} [params.audioSizeBytes=null] - Working WAV file size in bytes.
 * @param {Record<string, any>} [params.stageTimingsMs={}] - Stage timing telemetry map.
 * @returns {Promise<void>}
 */
export async function completeShortCallJob({ jobId, callId, durationSec, audioSizeBytes = null, stageTimingsMs = {} }) {
  await withTransaction(async (client) => {
    await client.query(
      `
      UPDATE calls
      SET status           = 'completed',
          duration_sec     = $1,
          audio_size_bytes = COALESCE($2, audio_size_bytes),
          summary_markdown = 'Short call without speech.',
          error_message    = NULL
      WHERE id = $3
      `,
      [durationSec, audioSizeBytes, callId],
    )

    await client.query(
      `
      UPDATE processing_jobs
      SET status           = 'completed',
          current_stage    = 'done',
          stage_started_at = NULL,
          stage_timings_ms = $1::jsonb,
          locked_at        = NULL,
          last_error       = NULL
      WHERE id = $2
      `,
      [JSON.stringify(stageTimingsMs), jobId],
    )
  })
}

/**
 * Persists full AI pipeline results inside a single transaction:
 * 1. Updates existing `call_participants` rows or inserts newly discovered speakers.
 * 2. Replaces `transcript_segments` with aligned ASR utterances linked to `participant_id`.
 * 3. Saves summary Markdown, structured `protocol_json`, `detected_language`, and `has_former_employee` on `calls`.
 * 4. Marks the `processing_jobs` record as `'completed'`.
 *
 * @param {Object} params
 * @param {string|number} params.jobId - `processing_jobs.id`.
 * @param {string|number} params.callId - `calls.id`.
 * @param {number} params.durationSec - Probed audio duration in seconds.
 * @param {number|null} [params.audioSizeBytes=null] - Working WAV file size in bytes.
 * @param {Record<string, any>} [params.stageTimingsMs={}] - Cumulative stage timing telemetry map.
 * @param {string} params.detectedLanguage - ISO-639-1 language code detected by ASR.
 * @param {string} params.summaryMarkdown - Generated Markdown call summary.
 * @param {Object} params.protocolJson - Structured call protocol (`topics`, `agreements`, `actionItems`, `sentiment`).
 * @param {Map<any, any>} params.speakerIdentities - Resolved speaker identities keyed by diarization speaker index.
 * @param {Object[]} params.segments - Ordered, speaker-aligned transcript segments.
 * @returns {Promise<void>}
 */
export async function saveCompletedCallAnalysis({ jobId, callId, durationSec, audioSizeBytes = null, stageTimingsMs = {}, detectedLanguage, summaryMarkdown, protocolJson, speakerIdentities, segments }) {
  await withTransaction(async (client) => {
    let hasFormerEmployee = false
    /** @type {Map<any, number|string>} */
    const participantIdBySpeaker = new Map()

    for (const [spkIdx, identity] of speakerIdentities.entries()) {
      if (identity.isFormerEmployee) {
        hasFormerEmployee = true
      }

      const safeFullName = clipStr(identity.fullName, 240)
      const safeMetaLabel = clipStr(identity.metaLabel, 240)

      if (identity.participantId) {
        await client.query(
          `
          UPDATE call_participants
          SET employee_id         = COALESCE($1, employee_id),
              display_name        = COALESCE($2, display_name),
              speaker_label       = COALESCE($3, speaker_label),
              is_former_employee  = $4,
              identification_src  = CASE WHEN $1 IS NOT NULL AND $5 = 'biometrics' THEN 'biometrics' WHEN identification_src = 'unknown' AND $1 IS NOT NULL THEN $5 ELSE identification_src END,
              similarity_score    = COALESCE($6, similarity_score),
              speech_duration_sec = $7
          WHERE id = $8
          `,
          [identity.employeeId || null, safeFullName, safeMetaLabel, Boolean(identity.isFormerEmployee), identity.identificationSrc || 'biometrics', identity.similarity ?? null, identity.speechDurationSec ?? 0, identity.participantId],
        )
        participantIdBySpeaker.set(spkIdx, identity.participantId)
      } else {
        const insPart = await client.query(
          `
          INSERT INTO call_participants (
            call_id, employee_id, channel_role, speaker_label, display_name,
            is_former_employee, identification_src, similarity_score, speech_duration_sec
          )
          VALUES ($1, $2, 'mixed', $3, $4, $5, $6, $7, $8)
          RETURNING id
          `,
          [callId, identity.employeeId || null, safeMetaLabel || `speaker_${spkIdx}`, safeFullName || `Speaker ${Number(spkIdx) + 1}`, Boolean(identity.isFormerEmployee), identity.identificationSrc || 'unknown', identity.similarity ?? null, identity.speechDurationSec ?? 0],
        )
        participantIdBySpeaker.set(spkIdx, insPart.rows.at(0).id)
      }
    }

    await client.query(`DELETE FROM transcript_segments WHERE call_id = $1`, [callId])

    for (const seg of segments) {
      const resolvedParticipantId = seg.participantId || participantIdBySpeaker.get(seg.spkIdx) || null
      await client.query(
        `
        INSERT INTO transcript_segments (
          call_id,
          participant_id,
          segment_index,
          start_sec,
          end_sec,
          raw_asr_text,
          edited_text,
          avg_logprob,
          is_overlap,
          is_low_confidence
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        `,
        [callId, resolvedParticipantId, seg.segmentIndex, seg.startSec, seg.endSec, seg.text, seg.text, seg.avgLogprob, Boolean(seg.isOverlap), Boolean(seg.isLowConfidence)],
      )
    }

    await client.query(
      `
      UPDATE calls
      SET status              = 'completed',
          duration_sec        = $1,
          audio_size_bytes    = COALESCE($2, audio_size_bytes),
          detected_language   = $3,
          summary_markdown    = $4,
          protocol_json       = $5::jsonb,
          has_former_employee = has_former_employee OR $6,
          error_message       = NULL
      WHERE id = $7
      `,
      [durationSec, audioSizeBytes, detectedLanguage || 'ru', summaryMarkdown, JSON.stringify(protocolJson), hasFormerEmployee, callId],
    )

    await client.query(
      `
      UPDATE processing_jobs
      SET status           = 'completed',
          current_stage    = 'done',
          stage_started_at = NULL,
          stage_timings_ms = $1::jsonb,
          locked_at        = NULL,
          last_error       = NULL
      WHERE id = $2
      `,
      [JSON.stringify(stageTimingsMs), jobId],
    )
  })
}
