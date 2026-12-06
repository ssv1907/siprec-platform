// tools/audit/env-auditor.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Static `.env` configuration auditor (`tools/audit/env-auditor.js`).
 * Parses `required('VAR')` and `requiredAny(['VAR_A', 'VAR_B'])` declarations in `backend/core/config.js`
 * and verifies that non-empty values exist in the root `.env` file.
 */

const fs = require('node:fs/promises')

/**
 * Validates that every required environment variable declared in `configPath` is defined and non-empty in `envPath`.
 *
 * @param {string} configPath Absolute path to `backend/core/config.js`.
 * @param {string} envPath Absolute path to `.env`.
 * @returns {Promise<string[]>} List of missing-configuration diagnostic messages.
 */
async function auditEnvConfig(configPath, envPath) {
  /** @type {string[]} */
  const issues = []
  let configCode = ''
  let envContent = ''

  try {
    configCode = await fs.readFile(configPath, 'utf8')
  } catch {
    return [`Configuration file not found: ${configPath}`]
  }

  try {
    envContent = await fs.readFile(envPath, 'utf8')
  } catch {
    return [`Environment file not found: ${envPath}`]
  }

  /** @type {Map<string, string>} */
  const definedVars = new Map()
  for (const rawLine of envContent.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx === -1) continue
    const key = line.slice(0, eqIdx).trim()
    const val = line
      .slice(eqIdx + 1)
      .trim()
      .replace(/^['"]|['"]$/g, '')
    definedVars.set(key, val)
  }

  // Check single required variables: `required('VAR_NAME')`
  const reqRegex = /\brequired\(\s*['"]([A-Z0-9_]+)['"]/g
  let match = null
  while ((match = reqRegex.exec(configCode)) !== null) {
    const [, varName] = match
    if (!definedVars.get(varName)) {
      issues.push(`Required variable ${varName} is missing or empty in .env (declared via required() in config.js)`)
    }
  }

  // Check alternative required variable groups: `requiredAny(['VAR_A', 'VAR_B'])`
  const reqAnyRegex = /\brequiredAny\(\s*\[([^\]]+)\]/g
  while ((match = reqAnyRegex.exec(configCode)) !== null) {
    const [, listRaw] = match
    const names = [...listRaw.matchAll(/['"]([A-Z0-9_]+)['"]/g)].map((m) => m.at(1))
    if (names.length > 0 && !names.some((name) => Boolean(name && definedVars.get(name)))) {
      issues.push(`None of the required alternative variables are set in .env (${names.join(' or ')})`)
    }
  }

  return issues
}

module.exports = { auditEnvConfig }
