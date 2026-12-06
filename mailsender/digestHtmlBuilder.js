// mailsender/digestHtmlBuilder.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Builds the daily morning operational digest email (`subject`, `html`, and `text`)
 * for the SIPREC AI platform by assembling queue status banners, 24-hour CPU load charts,
 * stage timing benchmarks, failed call tables, host resource metrics, and voiceprint enrollment stats.
 */

import { buildBenchmarksTableHtml, buildFailedCallsTableHtml } from './htmlAnalyticsTables.js'
import { buildHourlyCpuChartHtml, escHtml } from './htmlFormatters.js'
import { buildEnrollmentTableHtml, buildSystemTablesHtml } from './htmlInfraTables.js'

/**
 * Composes the daily morning digest email payload (`subject`, `html`, `text`).
 *
 * @param {object} params
 * @param {any} params.data Aggregated 24-hour call, queue, benchmark, and voiceprint metrics.
 * @param {any} params.sys Host system telemetry (hostname, uptime, CPU, RAM, disks, processes).
 * @param {string} params.reportDateMsk Formatted report timestamp string (Moscow time).
 * @returns {{ subject: string, html: string, text: string }}
 */
export function buildDailyDigestEmail({ data, sys, reportDateMsk }) {
  const { pending_cnt: pendingCnt, locked_cnt: lockedCnt } = data.queueState
  const isAllAsleep = pendingCnt === 0 && lockedCnt === 0

  const sleepBannerHtml = isAllAsleep
    ? `<div style="background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46;padding:12px 16px;border-radius:8px;font-weight:600;margin-bottom:18px;">
         😴 Everyone is asleep — AI processing queue is completely drained (pending: 0, active: 0). Completed in 24h: ${data.totalCompleted24h} calls.
       </div>`
    : `<div style="background:#fffbeb;border:1px solid #fcd34d;color:#92400e;padding:12px 16px;border-radius:8px;font-weight:600;margin-bottom:18px;">
         ⚡ Worker is still busy — pending: ${pendingCnt}, actively processing: ${lockedCnt}. Completed in 24h: ${data.totalCompleted24h} calls.
       </div>`

  const enrolledCount = data.enrollmentEmployees.filter((/** @type {any} */ e) => e.enrollment_status === 'enrolled').length
  const enrollingCount = data.enrollmentEmployees.filter((/** @type {any} */ e) => e.enrollment_status === 'enrolling').length

  const html = `
  <!DOCTYPE html>
  <html lang="en">
  <head><meta charset="UTF-8" /></head>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;background:#f1f5f9;margin:0;padding:16px;color:#0f172a;">
    <div style="max-width:780px;margin:0 auto;background:#ffffff;border-radius:10px;padding:24px;border:1px solid #e2e8f0;">
      <h2 style="margin:0 0 4px;font-size:20px;color:#0f172a;">📊 SIPREC AI Morning Digest (${escHtml(sys.hostname)})</h2>
      <div style="font-size:13px;color:#64748b;margin-bottom:16px;">Generated: ${escHtml(reportDateMsk)} MSK • Server uptime: ${escHtml(sys.uptime)}</div>

      ${sleepBannerHtml}

      <h3 style="margin:18px 0 6px;font-size:15px;color:#1e293b;">1. Hourly AI Pipeline Load (CPU) — Last 24 Hours</h3>
      ${buildHourlyCpuChartHtml(data.hourlyLoad)}

      <h3 style="margin:22px 0 8px;font-size:15px;color:#1e293b;">2. Processing Stage Timings by Call Duration</h3>
      ${buildBenchmarksTableHtml(data.benchmarks)}

      <h3 style="margin:22px 0 6px;font-size:15px;color:#1e293b;">3. Failed Calls — Last 24 Hours (${data.failedCalls.length})</h3>
      ${buildFailedCallsTableHtml(data.failedCalls)}

      <h3 style="margin:22px 0 6px;font-size:15px;color:#1e293b;">4. Server Resources, Process CPU & Disks</h3>
      ${buildSystemTablesHtml(sys)}

      <h3 style="margin:22px 0 6px;font-size:15px;color:#1e293b;">5. Voiceprints (total: ${data.voiceprintsTotal}, enrolled: ${enrolledCount}, enrolling: ${enrollingCount})</h3>
      ${buildEnrollmentTableHtml(data.enrollmentEmployees)}
    </div>
  </body>
  </html>
  `

  const subject = `[SIPREC AI] Morning Digest ${reportDateMsk} — ${isAllAsleep ? 'All asleep' : `pending ${pendingCnt}`} | voiceprints: ${data.voiceprintsTotal}`
  const text = `SIPREC AI Digest (${reportDateMsk} MSK). Completed in 24h: ${data.totalCompleted24h}. Queue: pending=${pendingCnt}, locked=${lockedCnt}. Failed in 24h: ${data.failedCalls.length}. Voiceprints: ${data.voiceprintsTotal}. RAM: ${sys.memory.usedGb}/${sys.memory.totalGb} GB.`

  return { subject, html, text }
}
