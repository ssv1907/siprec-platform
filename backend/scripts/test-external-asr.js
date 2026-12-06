// backend/scripts/test-external-asr.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Diagnostic CLI smoke-test for the external GPU ASR integration.
 * Verifies NTLM proxy / OAuth2-proxy SSO authentication against `/api/transcriptions`
 * and optionally runs a full end-to-end transcription + remote cleanup on a supplied WAV file.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { transcribeWithExternalGpu } from '../modules/external-asr/externalAsrClient.js'
import { curlNtlmRequest, getExternalAsrConfig } from '../modules/external-asr/ntlmClient.js'

/** Executes NTLM/SSO connectivity probe and optional WAV transcription test. */
async function main() {
  const rawArg = process.argv.at(2)
  const wavArg = rawArg ? path.resolve(rawArg) : null
  const cfg = getExternalAsrConfig()

  console.log('1. Config:', { configured: cfg.configured, baseUrl: cfg.baseUrl, proxy: Boolean(cfg.proxyUrl), insecureTls: cfg.insecureTls })
  if (!cfg.configured) {
    console.error('ERROR: External ASR is not configured in .env')
    process.exit(1)
  }

  console.log('2. Testing NTLM proxy + SSO probe...')
  const probe = await curlNtlmRequest(cfg, { method: 'GET', url: `${cfg.baseUrl}/api/transcriptions` })
  console.log('Probe HTTP status:', probe.statusCode)

  if (probe.statusCode === 302 || probe.statusCode === 401 || probe.statusCode === 403 || probe.statusCode === 407) {
    console.error(`ERROR: Auth rejected (HTTP ${probe.statusCode})`)
    process.exit(1)
  }

  if (!wavArg) {
    console.log('SUCCESS: NTLM proxy + SSO verified!')
    return
  }

  await fs.access(wavArg)
  console.log('3. Testing full transcription + remote cleanup...')
  const res = await transcribeWithExternalGpu(wavArg, { language: 'ru', callId: 'CLI-TEST' })
  console.log('SUCCESS:', { language: res.language, segmentsCount: res.segments.length, textPreview: res.text.slice(0, 150) })
}

main().catch((err) => {
  console.error('TEST FAILED:', err?.message || err)
  process.exit(1)
})
