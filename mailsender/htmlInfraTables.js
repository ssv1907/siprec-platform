// mailsender/htmlInfraTables.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview HTML email table builders for infrastructure telemetry and voiceprint enrollment
 * in the daily digest (`mailsender`):
 * - `buildSystemTablesHtml`: Renders CPU/RAM summary banner, systemd service process metrics, and disk usage tables.
 * - `buildEnrollmentTableHtml`: Renders employee voiceprint enrollment status, clean speech progress (`120.0s` target), and call counts.
 */

import { escHtml, renderHtmlTable } from './htmlFormatters.js'

/**
 * Builds the HTML summary banner, service process metrics table, and disk usage table.
 *
 * @param {{
 *   cpu: { cores: number, load1: number|string, load5: number|string, load15: number|string },
 *   memory: { usedGb: number|string, totalGb: number|string, usedPercent: number|string, freeGb: number|string },
 *   processes: Array<{ label: string, pid: number|string, uptimeFormatted: string, cpuMinutes: number|string, rssMb: number|string }>,
 *   disks: Array<{ mount: string, filesystem: string, used: string, size: string, avail: string, usePercent: string, useNum: number }>
 * }} sys
 * @returns {string}
 */
export function buildSystemTablesHtml(sys) {
  const summaryHtml = `
    <div style="font-size:13px;background:#f8fafc;padding:10px 12px;border-radius:6px;border:1px solid #e2e8f0;margin-bottom:10px;">
      <strong>CPU (${sys.cpu.cores} cores):</strong> Load Average ${sys.cpu.load1} / ${sys.cpu.load5} / ${sys.cpu.load15} &nbsp;|&nbsp;
      <strong>RAM:</strong> ${sys.memory.usedGb} / ${sys.memory.totalGb} GB (${sys.memory.usedPercent}%, free ${sys.memory.freeGb} GB)
    </div>`

  const procHeaders = [{ label: 'Service / Process' }, { label: 'PID', align: 'center' }, { label: 'Uptime', align: 'right' }, { label: 'CPU Time', align: 'right' }, { label: 'RSS Memory', align: 'right' }]
  const procRows = sys.processes
    .map(
      (p) => `
      <tr>
        <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;font-weight:600;">${escHtml(p.label)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:center;">${p.pid}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${escHtml(p.uptimeFormatted)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600;color:#2563eb;">${p.cpuMinutes} min</td>
        <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${p.rssMb} MB</td>
      </tr>`,
    )
    .join('')

  const diskHeaders = [{ label: 'Mount Point' }, { label: 'Partition' }, { label: 'Used / Total', align: 'right' }, { label: 'Available', align: 'right' }, { label: 'Use %', align: 'right' }]
  const diskRows = sys.disks
    .map((d) => {
      const warnColor = d.useNum >= 85 ? '#dc2626' : d.useNum >= 70 ? '#d97706' : '#059669'
      return `
        <tr>
          <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${escHtml(d.mount)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;color:#64748b;">${escHtml(d.filesystem)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${escHtml(d.used)} / ${escHtml(d.size)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;">${escHtml(d.avail)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:${warnColor};">${escHtml(d.usePercent)}</td>
        </tr>`
    })
    .join('')

  return summaryHtml + renderHtmlTable(procHeaders, procRows) + renderHtmlTable(diskHeaders, diskRows)
}

/**
 * Builds the HTML table displaying employee voiceprint enrollment status and accumulated clean speech seconds.
 *
 * @param {Array<{
 *   full_name: string,
 *   enrollment_status: string,
 *   clean_speech_sec: number|string,
 *   enrolled_calls_cnt: number
 * }>} enrollmentEmployees
 * @returns {string}
 */
export function buildEnrollmentTableHtml(enrollmentEmployees) {
  const headers = [{ label: 'Employee' }, { label: 'Status' }, { label: 'Clean Speech', align: 'right' }, { label: 'Calls', align: 'center' }]
  const rows = enrollmentEmployees
    .map((emp) => {
      const sec = Number(emp.clean_speech_sec || 0)
      const pct = Math.min(100, Math.round((sec / 120) * 100))
      const badge = emp.enrollment_status === 'enrolled' ? `<span style="background:#dcfce7;color:#166534;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;">enrolled</span>` : `<span style="background:#e0f2fe;color:#075985;padding:2px 6px;border-radius:4px;font-size:11px;">enrolling (${pct}%)</span>`

      return `
        <tr>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;">${escHtml(emp.full_name)}</td>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;">${badge}</td>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;text-align:right;font-weight:600;">${sec.toFixed(1)} / 120.0s</td>
          <td style="padding:5px 8px;border-bottom:1px solid #f1f5f9;text-align:center;">${emp.enrolled_calls_cnt}</td>
        </tr>`
    })
    .join('')

  return renderHtmlTable(headers, rows)
}
