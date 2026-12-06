// backend/core/logger.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Zero-dependency structured console logger with scope prefixes and `LOG_LEVEL` filtering.
 * Routes `debug`/`info` to `stdout` and `warn`/`error` to `stderr` for clean systemd/Docker log separation.
 */

import { inspect } from 'node:util'

const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
})

const currentLevelName = (process.env.LOG_LEVEL || 'info').toLowerCase()
const minLevel = LEVELS[currentLevelName] ?? LEVELS.info

/** Serializes objects and `Error` instances into single-line strings without ANSI colors. */
function formatArg(arg) {
  if (arg instanceof Error) {
    return inspect(arg, { depth: 5, colors: false, breakLength: Infinity })
  }
  if (typeof arg === 'object' && arg !== null) {
    return inspect(arg, { depth: 4, colors: false, breakLength: Infinity })
  }
  return String(arg)
}

function writeLog(levelName, scope, args) {
  if (LEVELS[levelName] < minLevel) {
    return
  }
  const ts = new Date().toISOString()
  const levelTag = levelName.toUpperCase().padEnd(5, ' ')
  const message = args.map(formatArg).join(' ')
  const line = `${ts} [${levelTag}] [${scope}] ${message}\n`

  // Route warnings and errors to stderr for log collectors
  if (LEVELS[levelName] >= LEVELS.warn) {
    process.stderr.write(line)
  } else {
    process.stdout.write(line)
  }
}

/**
 * Creates a scoped, immutable logger instance.
 * Output format: `<ISO-timestamp> [<LEVEL>] [<scope>] <message>`
 *
 * @param {string} [scope='APP'] - Component or module tag printed in brackets (e.g., `'DB'`, `'SIPREC'`).
 * @returns {Readonly<{
 *   debug: (...args: any[]) => void,
 *   info: (...args: any[]) => void,
 *   warn: (...args: any[]) => void,
 *   error: (...args: any[]) => void
 * }>}
 */
export function createLogger(scope = 'APP') {
  return Object.freeze({
    debug: (...args) => writeLog('debug', scope, args),
    info: (...args) => writeLog('info', scope, args),
    warn: (...args) => writeLog('warn', scope, args),
    error: (...args) => writeLog('error', scope, args),
  })
}
