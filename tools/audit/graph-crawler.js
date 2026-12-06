// tools/audit/graph-crawler.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Backend dependency graph crawler (`tools/audit/graph-crawler.js`).
 * Traverses relative ESM/CommonJS imports starting from entry point files, verifies that imported
 * files exist and export all referenced named/default symbols, and delegates embedded SQL
 * template validation to `sql-auditor.js`.
 */

const fs = require('node:fs/promises')
const path = require('node:path')
const { parseModuleAst } = require('./module-parser.js')
const { auditSqlTemplates } = require('./sql-auditor.js')

/**
 * Crawls the local module dependency graph from `entryFiles` and audits imports and SQL queries.
 *
 * @param {string[]} entryFiles
 * @param {{
 *   projectRoot: string,
 *   schema: Map<string, Set<string>>,
 *   externalSqlFiles: Set<string>
 * }} options
 * @returns {Promise<{ visited: Set<string>, report: Array<{ file: string, issues: string[] }> }>}
 */
async function crawlDependencyGraph(entryFiles, { projectRoot, schema, externalSqlFiles }) {
  /** @type {Set<string>} */
  const visited = new Set()
  const queue = [...entryFiles]
  /** @type {Array<{ file: string, issues: string[] }>} */
  const report = []

  while (queue.length > 0) {
    const currentFile = queue.shift()
    if (!currentFile || visited.has(currentFile)) continue
    visited.add(currentFile)

    let code = ''
    try {
      code = await fs.readFile(currentFile, 'utf8')
    } catch (/** @type {any} */ err) {
      report.push({
        file: path.relative(projectRoot, currentFile),
        issues: [`File not found on disk: ${err.message}`],
      })
      continue
    }

    /** @type {string[]} */
    const fileIssues = []
    const { imports, sqlTemplates } = parseModuleAst(currentFile, code)

    for (const imp of imports) {
      const resolvedTarget = path.resolve(path.dirname(currentFile), imp.specifier)
      let targetCode = ''

      try {
        targetCode = await fs.readFile(resolvedTarget, 'utf8')
      } catch {
        fileIssues.push(`Broken import "${imp.specifier}" -> file does not exist`)
        continue
      }

      const { exports: targetExports } = parseModuleAst(resolvedTarget, targetCode)
      for (const sym of imp.named) {
        if (!targetExports.has(sym)) {
          fileIssues.push(`Module "${imp.specifier}" does not export "${sym}"`)
        }
      }
      if (imp.hasDefault && !targetExports.has('default')) {
        fileIssues.push(`Module "${imp.specifier}" does not have a default export`)
      }

      if (!visited.has(resolvedTarget)) {
        queue.push(resolvedTarget)
      }
    }

    const sqlIssues = auditSqlTemplates(currentFile, sqlTemplates, schema, externalSqlFiles)
    fileIssues.push(...sqlIssues)

    report.push({
      file: path.relative(projectRoot, currentFile),
      issues: fileIssues,
    })
  }

  return { visited, report }
}

/**
 * Recursively lists all `.js` files under `dir`, skipping `node_modules`.
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listAllJsFiles(dir) {
  /** @type {string[]} */
  const out = []
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listAllJsFiles(full)))
    } else if (entry.name.endsWith('.js')) {
      out.push(full)
    }
  }
  return out
}

module.exports = { crawlDependencyGraph, listAllJsFiles }
