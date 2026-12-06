// mailsender/sendDailyDigest.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview CLI entrypoint for the daily morning operational digest (`mailsender/sendDailyDigest.js`).
 * Loads environment variables from the repository root `.env`, collects 24-hour PostgreSQL call analytics
 * and host telemetry in parallel, renders the HTML/plain-text digest email, and sends it via SMTP.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDailyDigestEmail } from './digestHtmlBuilder.js'
import { fetchDailyDigestData } from './digestSqlQueries.js'
import { sendDigestEmail } from './smtpMailer.js'
import { collectSystemMetrics } from './systemMetrics.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Populates `process.env` from the repository root `.env` file without overriding existing environment variables.
 *
 * @returns {void}
 */
function loadRootEnv() {
  const envPath = path.resolve(__dirname, '../.env')
  if (!fs.existsSync(envPath)) return

  const lines = fs.readFileSync(envPath, 'utf8').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx === -1) continue

    const key = line.slice(0, eqIdx).trim()
    let val = line.slice(eqIdx + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val
    }
  }
}

/**
 * Formats the current timestamp in `Europe/Moscow` time (`DD.MM.YYYY, HH:MM`).
 *
 * @returns {string}
 */
function formatMskTimestamp() {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date())
}

/**
 * Collects 24-hour metrics, builds the digest email, and dispatches it via SMTP.
 *
 * @returns {Promise<void>}
 */
async function main() {
  loadRootEnv()
  const reportDateMsk = formatMskTimestamp()

  console.log(`[MAILSENDER] Collecting metrics for the last 24 hours (${reportDateMsk} MSK)...`)
  const [data, sys] = await Promise.all([fetchDailyDigestData(), collectSystemMetrics()])

  const { subject, html, text } = buildDailyDigestEmail({ data, sys, reportDateMsk })
  const info = await sendDigestEmail({ subject, html, text })

  console.log(`[MAILSENDER] Morning digest sent successfully to ${process.env.REPORT_EMAIL_TO} (messageId=${info.messageId || 'ok'}).`)
}

main().catch((err) => {
  console.error('[MAILSENDER] Failed to generate or send morning digest:', err.message || err)
  process.exit(1)
})
