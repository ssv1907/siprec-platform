// mailsender/htmlFormatters.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Reusable HTML email formatting helpers for the daily digest (`mailsender`):
 * - `escHtml`: Escapes special HTML characters (`&`, `<`, `>`, `"`).
 * - `fmtSec`: Formats seconds as `Xm YYs` (when `>= 60s`) or `X.Ys`.
 * - `renderHtmlTable`: Wraps header definitions and pre-rendered `<tr>` rows into an email-safe table.
 * - `buildHourlyCpuChartHtml`: Renders a 24-hour vertical bar chart of AI pipeline CPU load.
 */

/**
 * Escapes HTML special characters to prevent markup injection in email templates.
 *
 * @param {unknown} str
 * @returns {string}
 */
export function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Formats a duration in seconds into a compact human-readable string (`1m 05s` or `12.3s`).
 *
 * @param {number|string} sec
 * @returns {string}
 */
export function fmtSec(sec) {
  const num = Number(sec || 0)
  if (num >= 60) {
    const m = Math.floor(num / 60)
    const s = Math.round(num % 60)
    return `${m}m ${String(s).padStart(2, '0')}s`
  }
  return `${num.toFixed(1)}s`
}

/**
 * Renders an email-compatible HTML table with inline styles.
 *
 * @param {Array<{ label: string, align?: string }>} headers
 * @param {string} bodyRowsHtml
 * @param {string} [borderColor='#e2e8f0']
 * @param {string} [headBg='#f8fafc']
 * @param {string} [headColor='#475569']
 * @returns {string}
 */
export function renderHtmlTable(headers, bodyRowsHtml, borderColor = '#e2e8f0', headBg = '#f8fafc', headColor = '#475569') {
  const thHtml = headers.map((h) => `<th style="padding:7px 8px;text-align:${h.align || 'left'};border-bottom:1px solid ${borderColor};">${escHtml(h.label)}</th>`).join('')

  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:12px;border:1px solid ${borderColor};margin-bottom:16px;">
      <thead><tr style="background:${headBg};color:${headColor};">${thHtml}</tr></thead>
      <tbody>${bodyRowsHtml}</tbody>
    </table>
  `
}

/**
 * Builds a 24-column vertical bar chart showing hourly completed call count and AI compute time.
 *
 * @param {Array<{ hour_msk: string, calls_cnt: number, compute_sec: number|string }>} hourlyLoad
 * @returns {string}
 */
export function buildHourlyCpuChartHtml(hourlyLoad) {
  if (!Array.isArray(hourlyLoad) || hourlyLoad.length === 0) {
    return '<p style="color:#64748b;font-size:13px;">No hourly activity data available for the last 24 hours.</p>'
  }

  const peakSec = Math.max(300, ...hourlyLoad.map((h) => Number(h.compute_sec || 0)))

  const cols = hourlyLoad
    .map((h) => {
      const val = Number(h.compute_sec || 0)
      const pct = Math.min(100, Math.round((val / peakSec) * 100))
      const barHeight = val > 0 ? Math.max(6, Math.round((pct / 100) * 72)) : 2
      const barColor = val === 0 ? '#e2e8f0' : pct >= 75 ? '#ef4444' : pct >= 40 ? '#f59e0b' : '#2563eb'
      const title = `${h.hour_msk}:00 MSK — calls: ${h.calls_cnt}, AI CPU time: ${fmtSec(val)}`

      return `
        <td style="vertical-align:bottom;text-align:center;padding:0 2px;width:4.1%;" title="${escHtml(title)}">
          <div style="font-size:9px;color:#64748b;margin-bottom:2px;">${h.calls_cnt > 0 ? h.calls_cnt : ''}</div>
          <div style="height:${barHeight}px;background:${barColor};border-radius:3px 3px 0 0;margin:0 auto;width:12px;"></div>
          <div style="font-size:10px;color:#475569;margin-top:4px;border-top:1px solid #cbd5e1;padding-top:2px;">${escHtml(h.hour_msk)}</div>
        </td>`
    })
    .join('')

  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px;">
      <tr>${cols}</tr>
    </table>
    <div style="font-size:11px;color:#64748b;margin-top:4px;">
      X-axis: hours (MSK); number above bar: processed calls; bar height: total AI engine compute time.
    </div>
  `
}
