// backend/sources/cms/index.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Cisco Meeting Server (CMS) call source adapter.
 * Registers the `'cms'` source descriptor using single-channel (`'mono'`) AI processing
 * via `runMonoPipeline` and standard RFC 7865 XML SIPREC metadata parsing.
 */

import { runMonoPipeline } from '../../modules/worker/monoPipeline.js'

/** Source descriptor for Cisco Meeting Server (CMS) SIPREC recordings. */
export const cmsSource = {
  id: 'cms',
  label: 'Cisco Meeting Server (CMS)',
  pipelineMode: 'mono',
  /**
   * CMS relies on standard RFC 7865 `application/rs-metadata+xml` rather than custom SIP headers.
   *
   * @returns {null}
   */
  parseHeaders() {
    return null
  },
  /**
   * Executes the single-channel mono AI pipeline (`diarization` -> `biometrics` -> `asr`).
   *
   * @param {Parameters<typeof runMonoPipeline>[0]} context
   * @returns {ReturnType<typeof runMonoPipeline>}
   */
  async runPipeline(context) {
    return runMonoPipeline(context)
  },
}
