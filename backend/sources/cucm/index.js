// backend/sources/cucm/index.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Cisco Unified Communications Manager (CUCM 15) Built-in-Bridge (BiB) source adapter.
 * Registers the `'cucm'` source descriptor using dual-channel (`'dual'`) AI processing
 * via `runOneOnOnePipeline` and proprietary Cisco BiB `From`/`Remote-Party-ID` header parsing.
 */

import { parseCiscoBibFromHeader } from '../../modules/siprec/ciscoBibParser.js'
import { runOneOnOnePipeline } from '../../modules/worker/oneOnOnePipeline.js'

/** Source descriptor for Cisco UCM 15 Built-in-Bridge (`1on1` stereo) SIPREC recordings. */
export const cucmSource = {
  id: 'cucm',
  label: 'Cisco UCM 15 (BiB)',
  pipelineMode: 'dual',
  /**
   * Extracts Cisco BiB URI parameters (`x-nearend`, `x-farend`, `x-refci`, `x-sessionid`) from SIP headers.
   *
   * @param {string} fromHeader - Raw SIP `From` header value.
   * @param {string} [remotePartyIdHeader] - Optional SIP `Remote-Party-ID` header value.
   * @returns {ReturnType<typeof parseCiscoBibFromHeader>}
   */
  parseHeaders(fromHeader, remotePartyIdHeader) {
    return parseCiscoBibFromHeader(fromHeader, remotePartyIdHeader)
  },
  /**
   * Executes the dual-channel (`near_end`/`far_end`) AI pipeline (`diarization` -> `biometrics` -> `asr`).
   *
   * @param {Parameters<typeof runOneOnOnePipeline>[0]} context
   * @returns {ReturnType<typeof runOneOnOnePipeline>}
   */
  async runPipeline(context) {
    return runOneOnOnePipeline(context)
  },
}
