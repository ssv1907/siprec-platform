// backend/core/config.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Centralized configuration loader.
 * Reads `ENV_FILE` (default: `/opt/siprec-platform/.env`) and fails fast on startup
 * if required infrastructure secrets or model paths are missing.
 */

import fs from 'node:fs'
import path from 'node:path'

// Load .env into process.env; silently skip if variables are injected externally (e.g., Docker/systemd)
const envFile = process.env.ENV_FILE || '/opt/siprec-platform/.env'
if (fs.existsSync(envFile)) {
  process.loadEnvFile(envFile)
}

function required(name, customHint = '') {
  const val = process.env[name]?.trim()
  if (!val) {
    const suffix = customHint ? `: ${customHint}` : ''
    throw new Error(`[CONFIG] The required environment variable ${name} is missing in /opt/siprec-platform/.env${suffix}`)
  }
  return val
}

/** Resolves the first non-empty env variable from a list of aliases (e.g., `PG_HOST` or `PGHOST`). */
function requiredAny(names, customHint = '') {
  for (const name of names) {
    const val = process.env[name]?.trim()
    if (val) return val
  }
  const suffix = customHint ? `: ${customHint}` : ''
  throw new Error(`[CONFIG] The required environment variable (${names.join(' or ')}) is missing in /opt/siprec-platform/.env${suffix}`)
}

function optional(name, defaultValue = '') {
  const val = process.env[name]?.trim()
  return val && val.length > 0 ? val : defaultValue
}

function optionalAny(names, defaultValue = '') {
  for (const name of names) {
    const val = process.env[name]?.trim()
    if (val && val.length > 0) return val
  }
  return defaultValue
}

/**
 * Builds a service base URL without a trailing slash.
 * Uses `urlVar` directly if set; otherwise falls back to `http://<hostVar>:<portVar>`.
 */
function resolveServiceUrl({ urlVar, hostVar, portVar, serviceLabel }) {
  const explicitUrl = optional(urlVar)
  if (explicitUrl) {
    return explicitUrl.replace(/\/+$/, '')
  }
  const host = required(hostVar, `Host ${serviceLabel} in .env is not specified`)
  const port = required(portVar, `Port ${serviceLabel} in .env is not specified`)
  return `http://${host}:${port}`
}

/** Immutable application configuration tree. */
export const config = Object.freeze({
  env: optional('NODE_ENV', 'production'),
  db: {
    url: required('DATABASE_URL'),
    host: optionalAny(['PG_HOST', 'PGHOST'], '127.0.0.1'),
    port: Number(optionalAny(['PG_PORT', 'PGPORT'], '5432')),
    database: optionalAny(['PG_DATABASE', 'PGDATABASE'], 'siprec_platform'),
    user: optionalAny(['PG_USER', 'PGUSER'], 'siprec_app'),
    password: requiredAny(['PG_PASSWORD', 'PGPASSWORD'], 'PostgreSQL database password in .env is not specified'),
  },
  api: {
    host: optional('API_HOST', '127.0.0.1'),
    port: Number(optional('API_PORT', '3000')),
    jwtSecret: required('JWT_SECRET'),
  },
  drachtio: {
    host: optional('DRACHTIO_HOST', '127.0.0.1'),
    port: Number(optional('DRACHTIO_PORT', '9022')),
    secret: optional('DRACHTIO_SECRET', 'cymru'),
  },
  freeswitch: {
    sipHost: optional('FS_SIP_HOST', '127.0.0.1'),
    eslHost: optional('FS_ESL_HOST', '127.0.0.1'),
    eslPort: Number(optional('FS_ESL_PORT', '8021')),
    eslPassword: optional('FS_ESL_PASSWORD', 'ClueCon'),
  },
  cucm: {
    host: optional('CUCM_HOST'),
    axlUser: optional('CUCM_AXL_USER'),
    axlPassword: optional('CUCM_AXL_PASSWORD'),
    axlVersion: optional('CUCM_AXL_VERSION', '15.0'),
  },
  cms: {
    host: optional('CMS_HOST'),
    apiUser: optional('CMS_API_USER'),
    apiPassword: optional('CMS_API_PASSWORD'),
  },
  ldap: {
    url: optional('LDAP_URL'),
    bindDn: optional('LDAP_BIND_DN'),
    bindPassword: optional('LDAP_BIND_PASSWORD'),
    baseDn: optional('LDAP_BASE_DN'),
  },
  ai: {
    whisperUrl: resolveServiceUrl({
      urlVar: 'WHISPER_URL',
      hostVar: 'WHISPER_HOST',
      portVar: 'WHISPER_PORT',
      serviceLabel: 'whisper-server',
    }),
    llamaUrl: resolveServiceUrl({
      urlVar: 'LLAMA_URL',
      hostVar: 'LLAMA_HOST',
      portVar: 'LLAMA_PORT',
      serviceLabel: 'llama-server',
    }),
    sherpaSegmentationModel: required('SHERPA_SEGMENTATION_MODEL', 'Path to Sherpa-ONNX segmentation model in .env is not specified'),
    sherpaEmbeddingModel: required('SHERPA_EMBEDDING_MODEL', 'Path to Sherpa-ONNX embedding model in .env is not specified'),
    sherpaVadModel: optional('SHERPA_VAD_MODEL', '/opt/ai-models/sherpa/silero_vad.onnx'),
    sherpaThreads: Number(optional('SHERPA_THREADS', '12')),
  },
  storage: {
    workAudioDir: path.resolve(optional('WORK_AUDIO_DIR', '/var/lib/siprec-platform/work')),
    recordsArchiveDir: path.resolve(optional('RECORDS_ARCHIVE_DIR', '/var/lib/siprec-platform/archive')),
    retentionDays: Number(optional('RETENTION_DAYS', '180')),
  },
})
