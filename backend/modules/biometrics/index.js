// backend/modules/biometrics/index.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Public barrel entrypoint for the voice biometrics module.
 * Re-exports speaker identification, Rolling Enrollment, call speaker matching,
 * threshold constants, and the global biometrics feature flag helper.
 */

import { isBiometricsEnabled } from '../settings/settingsService.js'
import { DEFAULT_MATCH_SIMILARITY_THRESHOLD, identifySpeakerByEmbedding, OVERRIDE_CUCM_OWNER_SIMILARITY_THRESHOLD, THRESHOLDS_VERSION, updateRollingEnrollment } from './biometricsCore.js'
import { identifyAndEnrollCallSpeakers } from './speakerMatcher.js'

export { DEFAULT_MATCH_SIMILARITY_THRESHOLD, identifyAndEnrollCallSpeakers, identifySpeakerByEmbedding, isBiometricsEnabled, OVERRIDE_CUCM_OWNER_SIMILARITY_THRESHOLD, THRESHOLDS_VERSION, updateRollingEnrollment }
