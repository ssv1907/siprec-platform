// mailsender/digestSqlQueries.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview PostgreSQL data-access module for the daily morning operational digest (`mailsender`).
 * Queries 24-hour completed call stage benchmarks, hourly AI compute load, failed calls,
 * current `processing_jobs` queue depth, total voiceprints, and Rolling Enrollment progress.
 */

import pg from 'pg'

const { Pool } = pg

/**
 * Computes average per-stage durations and worst-case total processing time for a duration bucket.
 *
 * @param {any[]} rows
 * @returns {{
 *   count: number,
 *   avgDurationSec: number,
 *   avgDiarSec: number,
 *   avgBioSec: number,
 *   avgAsrSec: number,
 *   avgLlmSec: number,
 *   avgTotalSec: number,
 *   maxTotalSec: number
 * } | null}
 */
function summarizeTimingRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return null
  }

  let sumDur = 0
  let sumDiar = 0
  let sumBio = 0
  let sumAsr = 0
  let sumLlm = 0
  let sumTotal = 0
  let maxTotal = 0

  for (const r of rows) {
    const dur = Number(r.duration_sec || 0)
    const diar = Number(r.diar_sec || 0)
    const bio = Number(r.bio_sec || 0)
    const asr = Number(r.asr_sec || 0)
    const llm = Number(r.llm_sec || 0)
    const tot = Number(r.total_sec || 0)

    sumDur += dur
    sumDiar += diar
    sumBio += bio
    sumAsr += asr
    sumLlm += llm
    sumTotal += tot
    if (tot > maxTotal) maxTotal = tot
  }

  const n = rows.length
  return {
    count: n,
    avgDurationSec: Number((sumDur / n).toFixed(1)),
    avgDiarSec: Number((sumDiar / n).toFixed(1)),
    avgBioSec: Number((sumBio / n).toFixed(1)),
    avgAsrSec: Number((sumAsr / n).toFixed(1)),
    avgLlmSec: Number((sumLlm / n).toFixed(1)),
    avgTotalSec: Number((sumTotal / n).toFixed(1)),
    maxTotalSec: Number(maxTotal.toFixed(1)),
  }
}

/**
 * Connects to PostgreSQL using `DATABASE_URL` and collects all 24-hour digest metrics.
 *
 * @returns {Promise<{
 *   totalCompleted24h: number,
 *   benchmarks: {
 *     around3Min: ReturnType<typeof summarizeTimingRows>,
 *     around10Min: ReturnType<typeof summarizeTimingRows>,
 *     around15Min: ReturnType<typeof summarizeTimingRows>,
 *     champion: any
 *   },
 *   hourlyLoad: any[],
 *   failedCalls: any[],
 *   queueState: { pending_cnt: number, locked_cnt: number, failed_24h_cnt: number },
 *   voiceprintsTotal: number,
 *   enrollmentEmployees: any[]
 * }>}
 */
export async function fetchDailyDigestData() {
  const connectionString = (process.env.DATABASE_URL || '').trim()
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not set in .env')
  }

  const pool = new Pool({ connectionString, max: 2 })

  try {
    // Completed calls (>= 5s) finished in the last 24 hours, ordered longest-first to identify the champion call
    const completedRes = await pool.query(`
      SELECT
        c.id AS call_id,
        c.call_type,
        c.caller_dn,
        c.callee_dn,
        ROUND(COALESCE(c.duration_sec, 0)::numeric, 1) AS duration_sec,
        ROUND(COALESCE((pj.stage_timings_ms->>'diarization')::numeric, 0) / 1000.0, 1) AS diar_sec,
        ROUND(COALESCE((pj.stage_timings_ms->>'biometrics')::numeric, 0) / 1000.0, 1) AS bio_sec,
        ROUND(COALESCE((pj.stage_timings_ms->>'asr')::numeric, 0) / 1000.0, 1) AS asr_sec,
        ROUND(COALESCE((pj.stage_timings_ms->>'llm_summary')::numeric, (pj.stage_timings_ms->>'llm')::numeric, 0) / 1000.0, 1) AS llm_sec,
        ROUND(COALESCE(
          (pj.stage_timings_ms->>'total')::numeric,
          COALESCE((pj.stage_timings_ms->>'prep')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'diarization')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'biometrics')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'asr')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'llm_summary')::numeric, (pj.stage_timings_ms->>'llm')::numeric, 0)
        ) / 1000.0, 1) AS total_sec,
        pj.updated_at AS finished_at
      FROM calls c
      JOIN processing_jobs pj ON pj.call_id = c.id
      WHERE c.status = 'completed'
        AND pj.status = 'completed'
        AND pj.updated_at >= NOW() - INTERVAL '24 hours'
        AND COALESCE(c.duration_sec, 0) >= 5
      ORDER BY c.duration_sec DESC
    `)

    const completedRows = completedRes.rows

    const around3Min = completedRows.filter((r) => Number(r.duration_sec) >= 90 && Number(r.duration_sec) <= 300)
    const around10Min = completedRows.filter((r) => Number(r.duration_sec) >= 420 && Number(r.duration_sec) <= 780)
    const around15Min = completedRows.filter((r) => Number(r.duration_sec) >= 780 && Number(r.duration_sec) <= 1200)
    const championRow = completedRows.at(0) || null

    // 24-hour rolling hourly series (Moscow time) of completed call count and total AI compute seconds
    const hourlyRes = await pool.query(`
      WITH hours AS (
        SELECT generate_series(
          date_trunc('hour', NOW() - INTERVAL '23 hours'),
          date_trunc('hour', NOW()),
          INTERVAL '1 hour'
        ) AS hour_slot
      )
      SELECT
        TO_CHAR(h.hour_slot AT TIME ZONE 'Europe/Moscow', 'HH24') AS hour_msk,
        COUNT(pj.id)::int AS calls_cnt,
        ROUND(COALESCE(SUM(
          COALESCE((pj.stage_timings_ms->>'diarization')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'biometrics')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'asr')::numeric, 0) +
          COALESCE((pj.stage_timings_ms->>'llm_summary')::numeric, (pj.stage_timings_ms->>'llm')::numeric, 0)
        ) / 1000.0, 0)::numeric, 0) AS compute_sec
      FROM hours h
      LEFT JOIN processing_jobs pj
        ON pj.status = 'completed'
       AND date_trunc('hour', pj.updated_at) = h.hour_slot
      GROUP BY h.hour_slot
      ORDER BY h.hour_slot ASC
    `)

    // Up to 30 most recent failed calls within the last 24 hours
    const failedRes = await pool.query(`
      SELECT
        id AS call_id,
        call_type,
        caller_dn,
        callee_dn,
        ROUND(COALESCE(duration_sec, 0)::numeric, 1) AS duration_sec,
        TO_CHAR(started_at AT TIME ZONE 'Europe/Moscow', 'DD.MM HH24:MI') AS started_msk,
        COALESCE(error_message, 'Unknown error') AS error_message
      FROM calls
      WHERE status = 'failed'
        AND started_at >= NOW() - INTERVAL '24 hours'
      ORDER BY id DESC
      LIMIT 30
    `)

    // Current processing queue snapshot (`pending`, `locked`, and 24h failed jobs)
    const queueRes = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_cnt,
        COUNT(*) FILTER (WHERE status = 'locked')::int AS locked_cnt,
        COUNT(*) FILTER (WHERE status = 'failed' AND updated_at >= NOW() - INTERVAL '24 hours')::int AS failed_24h_cnt
      FROM processing_jobs
    `)

    const vpCountRes = await pool.query(`SELECT COUNT(*)::int AS total FROM voiceprints`)
    const enrollRes = await pool.query(`
      SELECT
        id,
        full_name,
        enrollment_status,
        ROUND(COALESCE(clean_speech_sec, 0)::numeric, 1) AS clean_speech_sec,
        COALESCE(enrolled_calls_cnt, 0)::int AS enrolled_calls_cnt
      FROM employees
      WHERE enrollment_status IN ('enrolling', 'enrolled')
      ORDER BY
        CASE WHEN enrollment_status = 'enrolled' THEN 0 ELSE 1 END ASC,
        clean_speech_sec DESC,
        full_name ASC
    `)

    return {
      totalCompleted24h: completedRows.length,
      benchmarks: {
        around3Min: summarizeTimingRows(around3Min),
        around10Min: summarizeTimingRows(around10Min),
        around15Min: summarizeTimingRows(around15Min),
        champion: championRow,
      },
      hourlyLoad: hourlyRes.rows,
      failedCalls: failedRes.rows,
      queueState: queueRes.rows.at(0) || { pending_cnt: 0, locked_cnt: 0, failed_24h_cnt: 0 },
      voiceprintsTotal: vpCountRes.rows.at(0)?.total ?? 0,
      enrollmentEmployees: enrollRes.rows,
    }
  } finally {
    await pool.end()
  }
}
