// mailsender/htmlAnalyticsTables.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview HTML email table builders for call-processing analytics in the daily digest:
 * - `buildBenchmarksTableHtml`: Stage duration averages across call-length buckets plus the longest call of the day.
 * - `buildFailedCallsTableHtml`: Diagnostic table of calls that failed post-processing over the last 24 hours.
 */

import { escHtml, fmtSec, renderHtmlTable } from './htmlFormatters.js'

/**
 * Renders a single `<tr>` row for either a duration bucket summary or the longest ("champion") call.
 *
 * @param {string} label Row category display title.
 * @param {any} stats Aggregated bucket metrics or champion call row (`null` if no calls matched).
 * @param {boolean} [isChampion=false] Highlights the row in amber for the longest call of the day.
 * @returns {string}
 */
function buildBenchmarkRow(label, stats, isChampion = false) {
  if (!stats) {
    return `
      <tr>
        <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#334155;">${escHtml(label)}</td>
        <td colspan="6" style="padding:7px 8px;border-bottom:1px solid #e2e8f0;color:#94a3b8;font-style:italic;">No calls recorded in this duration range over the last 24 hours</td>
      </tr>`
  }

  if (isChampion) {
    return `
      <tr style="background:#fffbeb;">
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;font-weight:700;color:#92400e;">
          ${escHtml(label)}<br/><span style="font-weight:400;font-size:11px;color:#b45309;">ID #${stats.call_id} (${fmtSec(stats.duration_sec)})</span>
        </td>
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;text-align:center;">1</td>
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;text-align:right;">${fmtSec(stats.diar_sec)}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;text-align:right;">${fmtSec(stats.bio_sec)}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;text-align:right;">${fmtSec(stats.asr_sec)}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;text-align:right;">${fmtSec(stats.llm_sec)}</td>
        <td style="padding:7px 8px;border-bottom:1px solid #fde68a;text-align:right;font-weight:700;color:#92400e;">${fmtSec(stats.total_sec)}</td>
      </tr>`
  }

  return `
    <tr>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#1e293b;">
        ${escHtml(label)}<br/><span style="font-weight:400;font-size:11px;color:#64748b;">avg dur. ${fmtSec(stats.avgDurationSec)}</span>
      </td>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:center;">${stats.count}</td>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${fmtSec(stats.avgDiarSec)}</td>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${fmtSec(stats.avgBioSec)}</td>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${fmtSec(stats.avgAsrSec)}</td>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${fmtSec(stats.avgLlmSec)}</td>
      <td style="padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;">
        ${fmtSec(stats.avgTotalSec)}<br/><span style="font-weight:400;font-size:11px;color:#64748b;">max ${fmtSec(stats.maxTotalSec)}</span>
      </td>
    </tr>`
}

/**
 * Builds the HTML table of AI pipeline stage timings grouped by call duration buckets.
 *
 * @param {{ around3Min: any, around10Min: any, around15Min: any, champion: any }} benchmarks
 * @returns {string}
 */
export function buildBenchmarksTableHtml(benchmarks) {
  const headers = [{ label: 'Category' }, { label: 'Calls', align: 'center' }, { label: 'Sherpa', align: 'right' }, { label: 'Biometrics', align: 'right' }, { label: 'Whisper', align: 'right' }, { label: 'Gemma LLM', align: 'right' }, { label: 'Total', align: 'right' }]
  const rows = [buildBenchmarkRow('Around 3 min (1.5–5m)', benchmarks.around3Min), buildBenchmarkRow('Around 10 min (7–13m)', benchmarks.around10Min), buildBenchmarkRow('Around 15 min (13–20m)', benchmarks.around15Min), buildBenchmarkRow('🏆 Longest Call of the Day', benchmarks.champion, true)].join('')

  return renderHtmlTable(headers, rows)
}

/**
 * Builds the HTML table listing failed calls from the past 24 hours, or a green confirmation notice if none occurred.
 *
 * @param {any[]} failedCalls
 * @returns {string}
 */
export function buildFailedCallsTableHtml(failedCalls) {
  if (!Array.isArray(failedCalls) || failedCalls.length === 0) {
    return `<p style="color:#059669;font-size:13px;margin:6px 0 16px;">✅ No failed calls recorded in the last 24 hours.</p>`
  }

  const headers = [{ label: 'ID' }, { label: 'Time (MSK)' }, { label: 'Direction' }, { label: 'Error Reason' }]
  const rows = failedCalls
    .map(
      (f) => `
      <tr>
        <td style="padding:6px 8px;border-bottom:1px solid #fee2e2;font-weight:700;color:#b91c1c;">#${f.call_id}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #fee2e2;">${escHtml(f.started_msk)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #fee2e2;">${escHtml(f.caller_dn || '?')} → ${escHtml(f.callee_dn || '?')} (${f.duration_sec}s)</td>
        <td style="padding:6px 8px;border-bottom:1px solid #fee2e2;color:#7f1d1d;">${escHtml(f.error_message)}</td>
      </tr>`,
    )
    .join('')

  return renderHtmlTable(headers, rows, '#fecaca', '#fef2f2', '#991b1b')
}
