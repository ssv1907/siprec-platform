// backend/modules/external-asr/ntlmClient.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview `curl`-based HTTP client supporting NTLM / proxy-NTLM authentication and
 * OAuth2-proxy SSO cookie jar management (`_auth_proxy_session`) for external GPU ASR endpoints.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import '../../core/config.js'
import { createLogger } from '../../core/logger.js'

const execFileAsync = promisify(execFile)
const log = createLogger('EXTERNAL-ASR-NTLM')

const COOKIE_JAR_PATH = path.join(os.tmpdir(), 'siprec-external-asr-cookies.txt')
const NETRC_PATH = path.join(os.tmpdir(), 'siprec-external-asr-netrc')
const SESSION_TTL_MS = 20 * 60_000
let lastAuthMs = 0
/** @type {Promise<string>|null} */
let pendingAuthPromise = null

/**
 * Reads external GPU ASR endpoint, credential, proxy, and inference settings from `process.env`.
 *
 * @returns {{
 *   configured: boolean,
 *   baseUrl: string,
 *   username: string,
 *   password: string,
 *   domain: string,
 *   staticCookie: string,
 *   proxyUrl: string,
 *   insecureTls: boolean,
 *   model: string,
 *   batchSize: number
 * }}
 */
export function getExternalAsrConfig() {
  const baseUrl = String(process.env.EXTERNAL_ASR_URL || '')
    .trim()
    .replace(/\/+$/, '')
  const username = String(process.env.EXTERNAL_ASR_USER || '').trim()
  const password = String(process.env.EXTERNAL_ASR_PASSWORD || '').trim()
  const domain = String(process.env.EXTERNAL_ASR_DOMAIN || '').trim()
  const staticCookie = String(process.env.EXTERNAL_ASR_COOKIE || '').trim()
  const proxyUrl = String(process.env.EXTERNAL_ASR_PROXY || '').trim()
  const insecureTls =
    String(process.env.EXTERNAL_ASR_INSECURE_TLS || 'false')
      .trim()
      .toLowerCase() === 'true'
  const model = String(process.env.EXTERNAL_ASR_MODEL || 'large-v3').trim()
  const batchSize = Number(process.env.EXTERNAL_ASR_BATCH_SIZE || 16) || 16

  return {
    configured: Boolean(baseUrl && ((username && password) || staticCookie)),
    baseUrl,
    username,
    password,
    domain,
    staticCookie,
    proxyUrl,
    insecureTls,
    model,
    batchSize,
  }
}

/** Forces the cached SSO cookie jar to be refreshed on the next outbound request. */
export function invalidateExternalSession() {
  lastAuthMs = 0
}

/** Redacts passwords and `--proxy-user` credentials from `curl` error outputs before logging or throwing. */
function sanitizeErrorMessage(err, cfg) {
  let msg = String(err?.stderr || err?.message || err || 'Unknown curl error')
  if (cfg?.password) {
    msg = msg.split(cfg.password).join('***')
  }
  return msg.replace(/((?:-[uU]|--proxy-user)\s+[^\s:]+:)[^\s]+/g, '$1***').trim()
}

/** Writes a `0600`-permission `.netrc` file so `curl` avoids exposing credentials in `ps` process arguments. */
async function ensureNetrcFile(cfg) {
  if (!cfg.username || !cfg.password) return null
  const login = cfg.domain ? `${cfg.domain}\\${cfg.username}` : cfg.username
  const content = `default\nlogin ${login}\npassword ${cfg.password}\n`
  await fs.writeFile(NETRC_PATH, content, { mode: 0o600 })
  return NETRC_PATH
}

/** Executes the NTLM SSO login redirect flow and verifies `_auth_proxy_session` in the cookie jar. */
async function performNtlmSsoLogin(cfg) {
  const args = ['-sS', '-L', '--location-trusted', '-o', '/dev/null', '--ntlm', '-c', COOKIE_JAR_PATH]
  if (cfg.username && cfg.password) {
    const ntlmLogin = cfg.domain ? `${cfg.domain}\\${cfg.username}` : cfg.username
    args.push('-u', `${ntlmLogin}:${cfg.password}`)
  }
  if (cfg.insecureTls) args.push('-k')
  if (cfg.proxyUrl) {
    args.push('-x', cfg.proxyUrl, '--proxy-ntlm')
    if (cfg.username && cfg.password) {
      const proxyLogin = cfg.domain ? `${cfg.domain}\\${cfg.username}` : cfg.username
      args.push('--proxy-user', `${proxyLogin}:${cfg.password}`)
    }
  }
  await execFileAsync('curl', [...args, `${cfg.baseUrl}/transcribe`], { timeout: 30_000 }).catch(() => null)

  const authUrl = new URL('/auth/start', cfg.baseUrl)
  authUrl.searchParams.set('provider', 'login2')
  authUrl.searchParams.set('rd', `${cfg.baseUrl}/home`)

  let curlErr = null
  try {
    await execFileAsync('curl', [...args, '-b', COOKIE_JAR_PATH, authUrl.toString()], { timeout: 30_000 })
  } catch (err) {
    curlErr = err
  }

  const jarContent = await fs.readFile(COOKIE_JAR_PATH, 'utf8').catch(() => '')
  if (!jarContent.includes('_auth_proxy_session')) {
    throw new Error(sanitizeErrorMessage(curlErr || new Error('Missing _auth_proxy_session cookie after SSO login'), cfg))
  }
  lastAuthMs = Date.now()
  log.info('NTLM SSO redirect chain completed and session cookies cached')
  return COOKIE_JAR_PATH
}

/** Returns a valid cookie jar path, coalescing concurrent SSO login attempts into a single flight. */
async function ensureCookieJar(cfg, forceRefresh = false) {
  if (cfg.staticCookie) return null

  const hasFreshJar = !forceRefresh && lastAuthMs > 0 && Date.now() - lastAuthMs < SESSION_TTL_MS
  if (hasFreshJar) {
    const exists = await fs
      .access(COOKIE_JAR_PATH)
      .then(() => true)
      .catch(() => false)
    if (exists) return COOKIE_JAR_PATH
  }

  if (!pendingAuthPromise) {
    pendingAuthPromise = performNtlmSsoLogin(cfg).finally(() => {
      pendingAuthPromise = null
    })
  }
  return pendingAuthPromise
}

/** Executes a single `curl` HTTP request and splits the appended `%{http_code}` line from the response body. */
async function runCurlOnce(cfg, { method = 'GET', url, referer = '', formFilePath = null, timeoutMs = 30_000, forceRefresh = false }) {
  const netrcFile = await ensureNetrcFile(cfg)
  const cookieJar = await ensureCookieJar(cfg, forceRefresh)
  const args = ['-sS', '-X', method, '-w', '\n%{http_code}']

  if (netrcFile) args.push('--netrc-file', netrcFile)
  if (cfg.insecureTls) args.push('-k')
  if (cfg.proxyUrl) {
    args.push('-x', cfg.proxyUrl, '--proxy-ntlm')
    if (cfg.username && cfg.password) {
      const proxyLogin = cfg.domain ? `${cfg.domain}\\${cfg.username}` : cfg.username
      args.push('--proxy-user', `${proxyLogin}:${cfg.password}`)
    }
  }
  if (cfg.staticCookie) {
    args.push('-H', `Cookie: ${cfg.staticCookie}`)
  } else if (cookieJar) {
    args.push('-b', cookieJar, '-c', cookieJar)
  }
  if (referer) args.push('-H', `Referer: ${referer}`)
  args.push('-H', 'Accept: application/json, text/plain, */*')

  if (formFilePath) {
    args.push('-F', `file=@${formFilePath};type=audio/wav`)
  }
  args.push(url)

  let stdout = ''
  try {
    const res = await execFileAsync('curl', args, { timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024 })
    stdout = res.stdout
  } catch (err) {
    throw new Error(sanitizeErrorMessage(err, cfg))
  }

  const lastNewline = stdout.lastIndexOf('\n')
  const body = lastNewline >= 0 ? stdout.slice(0, lastNewline) : ''
  const statusCode = Number(lastNewline >= 0 ? stdout.slice(lastNewline + 1).trim() : 0)
  return { statusCode, body }
}

/**
 * Performs an HTTP request via `curl` with NTLM/SSO session cookies, automatically refreshing
 * expired SSO sessions once if the server responds with `302`, `307`, `401`, or `403`.
 *
 * @param {ReturnType<typeof getExternalAsrConfig>} cfg - External ASR configuration object.
 * @param {Object} options
 * @param {string} [options.method='GET'] - HTTP method.
 * @param {string} options.url - Target request URL.
 * @param {string} [options.referer=''] - Optional `Referer` header required by upstream proxy checks.
 * @param {string|null} [options.formFilePath=null] - Optional WAV file path attached as `multipart/form-data` (`file`).
 * @param {number} [options.timeoutMs=30_000] - Subprocess execution timeout in milliseconds.
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
export async function curlNtlmRequest(cfg, options) {
  const resp = await runCurlOnce(cfg, { ...options, forceRefresh: false })
  if (!cfg.staticCookie && (resp.statusCode === 302 || resp.statusCode === 307 || resp.statusCode === 401 || resp.statusCode === 403)) {
    log.warn(`External ASR session expired (HTTP ${resp.statusCode}), refreshing SSO cookies...`)
    invalidateExternalSession()
    return runCurlOnce(cfg, { ...options, forceRefresh: true })
  }
  return resp
}
