// tools/audit/schema-loader.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview PostgreSQL DDL schema loader (`tools/audit/schema-loader.js`).
 * Reads all `.sql` migration modules from `db/modules`, parses `CREATE TABLE` definitions,
 * and returns a normalized `Map<tableName, Set<columnName>>` for static SQL query verification.
 */

const fs = require('node:fs/promises')
const path = require('node:path')

/**
 * Parses all `.sql` files in `dbModulesDir` and extracts table/column definitions into a lowercase lookup map.
 *
 * @param {string} dbModulesDir Absolute path to `db/modules`.
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function loadDatabaseSchema(dbModulesDir) {
  /** @type {Map<string, Set<string>>} */
  const schema = new Map()
  /** @type {string[]} */
  let entries = []

  try {
    entries = await fs.readdir(dbModulesDir)
  } catch (/** @type {any} */ err) {
    throw new Error(`Failed to read database schema directory ${dbModulesDir}: ${err.message}`)
  }

  const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort()

  for (const file of sqlFiles) {
    const fullPath = path.join(dbModulesDir, file)
    const content = await fs.readFile(fullPath, 'utf8')
    const withoutComments = content.replace(/--.*$/gm, '')

    const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\);/gi
    let match = null

    while ((match = tableRegex.exec(withoutComments)) !== null) {
      const [, rawTableName, body] = match
      const tableName = rawTableName.toLowerCase()
      /** @type {Set<string>} */
      const columns = new Set()

      for (const rawLine of body.split('\n')) {
        const line = rawLine.trim().replace(/,$/, '')
        if (!line) continue
        if (/^(CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|EXCLUDE)\b/i.test(line)) {
          continue
        }
        const colMatch = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s+[A-Z]/i)
        if (colMatch) {
          const [, rawColName] = colMatch
          columns.add(rawColName.toLowerCase())
        }
      }

      schema.set(tableName, columns)
    }
  }

  return schema
}

module.exports = { loadDatabaseSchema }
