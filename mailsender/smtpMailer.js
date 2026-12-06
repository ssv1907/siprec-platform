// mailsender/smtpMailer.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview SMTP email transport wrapper (`mailsender/smtpMailer.js`) powered by Nodemailer.
 * Reads `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`,
 * and `REPORT_EMAIL_TO` from environment variables to dispatch the daily digest email.
 */

import nodemailer from 'nodemailer'

/**
 * Initializes a Nodemailer SMTP transport from environment variables.
 *
 * @returns {import('nodemailer').Transporter}
 */
function createSmtpTransport() {
  const host = (process.env.SMTP_HOST || '').trim()
  if (!host) {
    throw new Error('SMTP_HOST environment variable is not set in .env')
  }

  const port = Number(process.env.SMTP_PORT || 25)
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true'
  const user = (process.env.SMTP_USER || '').trim()
  const pass = (process.env.SMTP_PASS || '').trim()

  /** @type {any} */
  const transportOptions = {
    host,
    port,
    secure,
    ignoreTLS: port === 25 && !secure,
    tls: {
      rejectUnauthorized: false,
    },
  }

  if (user && pass) {
    transportOptions.auth = { user, pass }
  }

  return nodemailer.createTransport(transportOptions)
}

/**
 * Sends the rendered daily digest email to `REPORT_EMAIL_TO`.
 *
 * @param {{ subject: string, html: string, text: string }} params
 * @returns {Promise<any>}
 */
export async function sendDigestEmail({ subject, html, text }) {
  const to = (process.env.REPORT_EMAIL_TO || '').trim()
  if (!to) {
    throw new Error('REPORT_EMAIL_TO environment variable is not set in .env')
  }

  const from = (process.env.SMTP_FROM || 'siprec-ai@example.com').trim()
  const transporter = createSmtpTransport()

  return transporter.sendMail({
    from,
    to,
    subject,
    text,
    html,
  })
}
