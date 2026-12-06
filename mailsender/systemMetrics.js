// mailsender/systemMetrics.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Host and service process telemetry collector (`mailsender/systemMetrics.js`).
 * Gathers OS CPU load averages, RAM usage, physical disk utilization via `df -hP`,
 * and per-service uptime, CPU time, and RSS memory via `ps` for the daily digest email.
 */

import { execFile } from 'node:child_process'
import os from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Formats a duration in seconds as `Xd YYh ZZm`.
 *
 * @param {number} uptimeSec
 * @returns {string}
 */
function formatUptime(uptimeSec) {
  const totalMin = Math.floor(uptimeSec / 60)
  const days = Math.floor(totalMin / (60 * 24))
  const hours = Math.floor((totalMin % (60 * 24)) / 60)
  const mins = totalMin % 60
  return `${days}d ${String(hours).padStart(2, '0')}h ${String(mins).padStart(2, '0')}m`
}

/**
 * Collects mounted non-virtual filesystem capacity metrics using `df -hP`.
 *
 * @returns {Promise<Array<{ filesystem: string, size: string, used: string, avail: string, usePercent: string, useNum: number, mount: string }>>}
 */
async function collectDiskMetrics() {
  try {
    const { stdout } = await execFileAsync('df', ['-hP', '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'squashfs', '-x', 'overlay'])
    const lines = stdout.trim().split('\n').slice(1)
    return lines.map((line) => {
      const [filesystem = '', size = '', used = '', avail = '', usePercent = '0%', mount = ''] = line.trim().split(/\s+/)
      return {
        filesystem,
        size,
        used,
        avail,
        usePercent,
        useNum: Number.parseInt(String(usePercent).replace('%', ''), 10) || 0,
        mount,
      }
    })
  } catch {
    return []
  }
}

/**
 * Collects PID, elapsed uptime, cumulative CPU minutes, and RSS memory (MB) for core SIPREC AI processes.
 *
 * @returns {Promise<Array<{ label: string, pid: number, uptimeFormatted: string, cpuMinutes: number, rssMb: number }>>}
 */
async function collectAiProcessesMetrics() {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid,etimes,cputimes,rss,args', '--no-headers'])
    const targets = [
      { key: 'whisper', label: 'Whisper.cpp (ASR)', match: 'whisper-server' },
      { key: 'llama', label: 'Llama.cpp (Gemma LLM)', match: 'llama-server' },
      { key: 'worker', label: 'SIPREC AI Worker', match: 'modules/worker/processor.js' },
      { key: 'ingest', label: 'SIPREC Ingest', match: 'modules/siprec/ingest.js' },
    ]

    /** @type {Array<{ label: string, pid: number, uptimeFormatted: string, cpuMinutes: number, rssMb: number }>} */
    const found = []
    for (const line of stdout.trim().split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)
      if (!match) continue

      const [, pid, elapsedSec, cpuSec, rssKb, args] = match
      const target = targets.find((t) => args.includes(t.match))
      if (!target) continue

      found.push({
        label: target.label,
        pid: Number(pid),
        uptimeFormatted: formatUptime(Number(elapsedSec)),
        cpuMinutes: Number((Number(cpuSec) / 60).toFixed(1)),
        rssMb: Math.round(Number(rssKb) / 1024),
      })
    }
    return found
  } catch {
    return []
  }
}

/**
 * Collects host CPU, RAM, disk, and SIPREC AI process metrics in parallel.
 *
 * @returns {Promise<{
 *   hostname: string,
 *   uptime: string,
 *   cpu: { cores: number, load1: number, load5: number, load15: number, loadPercent15: number },
 *   memory: { totalGb: number, usedGb: number, freeGb: number, usedPercent: number },
 *   disks: Array<{ filesystem: string, size: string, used: string, avail: string, usePercent: string, useNum: number, mount: string }>,
 *   processes: Array<{ label: string, pid: number, uptimeFormatted: string, cpuMinutes: number, rssMb: number }>
 * }>}
 */
export async function collectSystemMetrics() {
  const cpuCount = os.cpus().length || 1
  const [load1, load5, load15] = os.loadavg()

  const totalMemBytes = os.totalmem()
  const freeMemBytes = os.freemem()
  const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes)

  const [disks, processes] = await Promise.all([collectDiskMetrics(), collectAiProcessesMetrics()])

  return {
    hostname: os.hostname(),
    uptime: formatUptime(os.uptime()),
    cpu: {
      cores: cpuCount,
      load1: Number(load1.toFixed(2)),
      load5: Number(load5.toFixed(2)),
      load15: Number(load15.toFixed(2)),
      loadPercent15: Math.min(100, Math.round((load15 / cpuCount) * 100)),
    },
    memory: {
      totalGb: Number((totalMemBytes / 1024 ** 3).toFixed(1)),
      usedGb: Number((usedMemBytes / 1024 ** 3).toFixed(1)),
      freeGb: Number((freeMemBytes / 1024 ** 3).toFixed(1)),
      usedPercent: Math.round((usedMemBytes / totalMemBytes) * 100),
    },
    disks,
    processes,
  }
}
