// backend/sources/registry.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview In-memory registry of pluggable call source adapters (e.g., `'cucm'`, `'cms'`).
 * Maps normalized lowercase source identifiers to adapter objects providing header parsers
 * and topology-specific AI worker pipeline runners.
 */

import { createLogger } from '../core/logger.js'

const log = createLogger('SOURCES-REGISTRY')

/**
 * @typedef {Object} SourceAdapter
 * @property {string} id - Unique source identifier (e.g., `'cucm'`, `'cms'`).
 * @property {string} [label] - Human-readable source display name.
 * @property {string} [pipelineMode] - Default audio channel topology (`'dual'` or `'mono'`).
 * @property {(fromHeader: string, remotePartyIdHeader?: string) => any} parseHeaders - SIP header metadata extractor.
 * @property {(context: any) => Promise<any>} runPipeline - Worker AI pipeline execution handler.
 */

/** @type {Map<string, SourceAdapter>} */
const sources = new Map()

/**
 * Registers a call source adapter under a normalized lowercase key (`name`).
 *
 * @param {string} name - Source identifier key (e.g., `'cucm'`, `'cms'`).
 * @param {SourceAdapter} adapter - Adapter implementation object.
 * @returns {void}
 */
export function registerSource(name, adapter) {
  const key = String(name || '')
    .trim()
    .toLowerCase()
  if (!key || !adapter) {
    throw new Error(`Invalid source adapter registration: ${name}`)
  }
  sources.set(key, adapter)
  log.info(`Connected call source: ${key} (${adapter.label || key})`)
}

/**
 * Looks up a registered source adapter by name (defaults to `'cucm'`), returning `null` if unregistered.
 *
 * @param {string} [name='cucm'] - Source identifier key.
 * @returns {SourceAdapter|null}
 */
export function getSourceAdapter(name) {
  const key = String(name || 'cucm')
    .trim()
    .toLowerCase()
  return sources.get(key) || null
}

/**
 * Returns a list of all currently registered source keys.
 *
 * @returns {string[]}
 */
export function listRegisteredSources() {
  return Array.from(sources.keys())
}
