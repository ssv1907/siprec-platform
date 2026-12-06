// tools/audit/sql-auditor.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Static SQL template auditor (`tools/audit/sql-auditor.js`).
 * Validates table names, table aliases, `INSERT INTO (...)` column lists, `UPDATE ... SET` assignments,
 * and `alias.column` references inside extracted SQL template literals against either the PostgreSQL
 * DDL schema or the CUCM Informix schema (`cucm-schema.js`).
 */

const { loadCucmInformixSchema } = require('./cucm-schema.js')

const CUCM_INFORMIX_SCHEMA = loadCucmInformixSchema()

const SQL_KEYWORDS = new Set([
  'select',
  'from',
  'where',
  'and',
  'or',
  'not',
  'in',
  'is',
  'null',
  'true',
  'false',
  'join',
  'left',
  'right',
  'inner',
  'outer',
  'full',
  'on',
  'as',
  'into',
  'values',
  'update',
  'set',
  'delete',
  'insert',
  'returning',
  'order',
  'by',
  'group',
  'having',
  'limit',
  'offset',
  'distinct',
  'case',
  'when',
  'then',
  'else',
  'end',
  'exists',
  'any',
  'all',
  'coalesce',
  'now',
  'interval',
  'excluded',
  'conflict',
  'do',
  'nothing',
  'text',
  'bigint',
  'int',
  'integer',
  'numeric',
  'boolean',
  'jsonb',
  'json',
  'vector',
  'timestamptz',
  'for',
  'of',
  'share',
  'skip',
  'locked',
  'first',
  'asc',
  'desc',
  'nulls',
  'last',
])

/**
 * Validates SQL statements extracted from `filePath` against the active PostgreSQL or CUCM Informix schema.
 *
 * @param {string} filePath Absolute path of the audited JS module.
 * @param {string[]} sqlTemplates Raw/normalized template literal strings collected from the AST.
 * @param {Map<string, Set<string>>} schema PostgreSQL schema (`table -> Set<column>`).
 * @param {Set<string>} [externalSqlFiles=new Set()] Set of file paths using CUCM Informix SQL instead of PostgreSQL.
 * @returns {string[]} List of schema mismatch diagnostic messages.
 */
function auditSqlTemplates(filePath, sqlTemplates, schema, externalSqlFiles = new Set()) {
  const isCucmInformixFile = externalSqlFiles.has(filePath)
  const activeSchema = isCucmInformixFile ? CUCM_INFORMIX_SCHEMA : schema
  const dialectLabel = isCucmInformixFile ? ' (CUCM Informix)' : ''

  /** @type {string[]} */
  const issues = []

  for (const sql of sqlTemplates) {
    if (!/\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i.test(sql)) {
      continue
    }

    /** @type {Map<string, string>} */
    const aliasToTable = new Map()

    // 1. Collect table references and aliases from FROM / JOIN / INTO / UPDATE clauses
    const tableRefRegex = /\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+(?:AS\s+)?([a-zA-Z_][a-zA-Z0-9_]*))?/gi
    let tMatch = null

    while ((tMatch = tableRefRegex.exec(sql)) !== null) {
      const [, rawTable, rawAlias] = tMatch
      const tableName = rawTable.toLowerCase()
      const maybeAlias = rawAlias ? rawAlias.toLowerCase() : null

      if (SQL_KEYWORDS.has(tableName) || tableName === '__expr__') continue

      aliasToTable.set(tableName, tableName)
      if (maybeAlias && !SQL_KEYWORDS.has(maybeAlias) && maybeAlias !== '__expr__') {
        aliasToTable.set(maybeAlias, tableName)
      }

      if (!activeSchema.has(tableName)) {
        issues.push(`Unknown table "${tableName}" in SQL query${dialectLabel}`)
      }
    }

    // 2. Validate column names in `INSERT INTO table (col1, col2) VALUES ...`
    const insertColsRegex = /\bINSERT\s+INTO\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([\s\S]*?)\)\s*VALUES/gi
    let insMatch = null
    while ((insMatch = insertColsRegex.exec(sql)) !== null) {
      const [, rawTable, rawCols] = insMatch
      const tableName = rawTable.toLowerCase()
      const tableCols = activeSchema.get(tableName)
      if (!tableCols) continue

      for (const rawCol of rawCols.split(',')) {
        const col = rawCol.trim().toLowerCase()
        if (col && !tableCols.has(col)) {
          issues.push(`Unknown column "${tableName}.${col}" in INSERT INTO${dialectLabel}`)
        }
      }
    }

    // 3. Validate assigned column names in `UPDATE table SET col = ...`
    const updateSetRegex = /\bUPDATE\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+(?:AS\s+)?[a-zA-Z_][a-zA-Z0-9_]*)?\s+SET\s+([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|$)/gi
    let updMatch = null
    while ((updMatch = updateSetRegex.exec(sql)) !== null) {
      const [, rawTable, setBody] = updMatch
      const tableName = rawTable.toLowerCase()
      const tableCols = activeSchema.get(tableName)
      if (!tableCols) continue

      const assignRegex = /(?:^|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=/g
      let aMatch = null
      while ((aMatch = assignRegex.exec(setBody)) !== null) {
        const [, rawCol] = aMatch
        const col = rawCol.toLowerCase()
        if (!tableCols.has(col)) {
          issues.push(`Unknown column "${tableName}.${col}" in UPDATE SET${dialectLabel}`)
        }
      }
    }

    // 4. Validate `alias.column` qualified column references against resolved table schemas
    const qualifiedColRegex = /\b([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\b/g
    let qMatch = null
    while ((qMatch = qualifiedColRegex.exec(sql)) !== null) {
      const [, rawAlias, rawCol] = qMatch
      const alias = rawAlias.toLowerCase()
      const col = rawCol.toLowerCase()
      const tableName = aliasToTable.get(alias)
      if (!tableName) continue

      const tableCols = activeSchema.get(tableName)
      if (tableCols && !tableCols.has(col)) {
        issues.push(`Unknown column "${alias}.${col}" (table "${tableName}"${dialectLabel})`)
      }
    }
  }

  return issues
}

module.exports = { auditSqlTemplates }
