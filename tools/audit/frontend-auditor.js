// tools/audit/frontend-auditor.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Frontend static auditor (`tools/audit/frontend-auditor.js`).
 * Verifies:
 * 1. Paired HTML tag balance across all Eta partial templates (`frontend/views/partials/*.html`).
 * 2. Existence and reachability of every `<%~ include('...') %>` partial reference.
 * 3. Uniqueness of `<script type="text/x-template" id="...">` definitions in `main.html`
 *    and validity of every `template: '#...'` reference across `frontend/public/js/`.
 * 4. Relative ESM import integrity starting from `frontend/public/js/app.js` plus orphan JS/HTML detection.
 */

const fs = require('node:fs/promises')
const path = require('node:path')
const { listAllJsFiles } = require('./graph-crawler.js')

const PAIRED_HTML_TAGS = new Set(['div', 'template', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'select', 'option', 'button', 'form', 'label', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'section', 'header', 'footer', 'nav', 'main', 'aside', 'audio', 'video', 'svg'])

/**
 * Checks opening/closing tag balance for paired HTML elements inside a partial template.
 *
 * @param {string} htmlContent
 * @param {string} relFilePath
 * @returns {string[]}
 */
function checkHtmlTagBalance(htmlContent, relFilePath) {
  /** @type {string[]} */
  const issues = []
  let cleaned = htmlContent
  let prev = ''
  do {
    prev = cleaned
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, '').replace(/<%[\s\S]*?%>/g, '')
  } while (cleaned !== prev)

  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s+(?:"[^"]*"|'[^']*'|[^"'<>])*)?(\/?)>/g
  /** @type {string[]} */
  const stack = []
  let match = tagRegex.exec(cleaned)

  while (match !== null) {
    const fullTag = match.at(0) || ''
    const tagName = String(match.at(1) || '').toLowerCase()
    const isSelfClosing = match.at(2) === '/'
    const isClosing = fullTag.startsWith('</')

    if (!isSelfClosing && PAIRED_HTML_TAGS.has(tagName)) {
      if (isClosing) {
        const last = stack.pop()
        if (!last) {
          issues.push(`${relFilePath}: unexpected closing tag </${tagName}>`)
        } else if (last !== tagName) {
          issues.push(`${relFilePath}: mismatched tags — expected </${last}>, found </${tagName}>`)
        }
      } else {
        stack.push(tagName)
      }
    }
    match = tagRegex.exec(cleaned)
  }

  for (const unclosed of stack) {
    issues.push(`${relFilePath}: unclosed tag <${unclosed}>`)
  }
  return issues
}

/**
 * Extracts relative template paths from `<%~ include('...') %>` directives.
 *
 * @param {string} htmlContent
 * @returns {string[]}
 */
function extractIncludePaths(htmlContent) {
  /** @type {string[]} */
  const results = []
  const rx = /<%~\s*include\(\s*['"]([^'"]+)['"]/g
  let m = rx.exec(htmlContent)
  while (m !== null) {
    const incPath = m.at(1)
    if (incPath) results.push(incPath)
    m = rx.exec(htmlContent)
  }
  return results
}

/**
 * Extracts relative ESM import specifiers (`from './...'` or `from '../...'`).
 *
 * @param {string} jsContent
 * @returns {string[]}
 */
function extractRelativeJsImports(jsContent) {
  /** @type {string[]} */
  const results = []
  const rx = /\bfrom\s+['"](\.[^'"]+)['"]/g
  let m = rx.exec(jsContent)
  while (m !== null) {
    const relPath = m.at(1)
    if (relPath) results.push(relPath)
    m = rx.exec(jsContent)
  }
  return results
}

/**
 * Recursively lists all `.html` files under `dirPath`.
 *
 * @param {string} dirPath
 * @returns {Promise<string[]>}
 */
async function listHtmlFiles(dirPath) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => [])
  /** @type {string[]} */
  const files = []
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listHtmlFiles(full)))
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      files.push(full)
    }
  }
  return files
}
/**
 * Traverses the frontend ESM dependency graph starting at `entryJsPath` and flags broken relative imports.
 *
 * @param {string} entryJsPath
 * @returns {Promise<{ visited: Set<string>, importIssues: string[] }>}
 */
async function collectFrontendJsGraph(entryJsPath) {
  /** @type {Set<string>} */
  const visited = new Set()
  const queue = [entryJsPath]
  /** @type {string[]} */
  const importIssues = []

  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || visited.has(current)) continue
    visited.add(current)

    let code = ''
    try {
      code = await fs.readFile(current, 'utf8')
    } catch {
      continue
    }

    for (const relImport of extractRelativeJsImports(code)) {
      const target = path.resolve(path.dirname(current), relImport)
      try {
        await fs.access(target)
        if (!visited.has(target)) queue.push(target)
      } catch {
        importIssues.push(`${path.basename(current)}: broken relative import "${relImport}"`)
      }
    }
  }

  return { visited, importIssues }
}

/**
 * Audits all frontend HTML templates, Eta includes, Vue `x-template` bindings, and ESM imports.
 *
 * @param {string} projectRoot
 * @returns {Promise<{
 *   issues: string[],
 *   orphanJs: string[],
 *   orphanPartials: string[],
 *   checkedJsCount: number,
 *   checkedHtmlCount: number
 * }>}
 */
async function auditFrontend(projectRoot) {
  const frontendDir = path.join(projectRoot, 'frontend')
  const layoutsDir = path.join(frontendDir, 'views/layouts')
  const partialsDir = path.join(frontendDir, 'views/partials')
  const jsDir = path.join(frontendDir, 'public/js')
  const mainLayoutPath = path.join(layoutsDir, 'main.html')
  const appEntryPath = path.join(jsDir, 'app.js')

  /** @type {string[]} */
  const issues = []
  /** @type {Set<string>} */
  const includedPartials = new Set()
  /** @type {Set<string>} */
  const definedTemplateIds = new Set()

  let mainHtml = ''
  try {
    mainHtml = await fs.readFile(mainLayoutPath, 'utf8')
  } catch {
    issues.push('Master layout not found: frontend/views/layouts/main.html')
    return { issues, orphanJs: [], orphanPartials: [], checkedJsCount: 0, checkedHtmlCount: 0 }
  }

  // Collect all <script type="text/x-template" id="..."> definitions in main.html
  const tplIdRegex = /<script[^>]*type=["']text\/x-template["'][^>]*id=["']([^"']+)["']/gi
  let tplMatch = tplIdRegex.exec(mainHtml)
  while (tplMatch !== null) {
    const tplId = tplMatch.at(1)
    if (tplId) {
      if (definedTemplateIds.has(tplId)) {
        issues.push(`main.html: duplicate template id="${tplId}"`)
      }
      definedTemplateIds.add(tplId)
    }
    tplMatch = tplIdRegex.exec(mainHtml)
  }

  // Validate HTML tag balance and <%~ include(...) %> paths across main.html and all partials
  const allHtmlFiles = [mainLayoutPath, ...(await listHtmlFiles(partialsDir))]
  for (const htmlFile of allHtmlFiles) {
    const relPath = path.relative(projectRoot, htmlFile)
    const content = await fs.readFile(htmlFile, 'utf8')

    if (htmlFile !== mainLayoutPath) {
      issues.push(...checkHtmlTagBalance(content, relPath))
    }

    for (const incRel of extractIncludePaths(content)) {
      const resolvedInc = path.resolve(path.dirname(htmlFile), incRel)
      try {
        await fs.access(resolvedInc)
        includedPartials.add(resolvedInc)
      } catch {
        issues.push(`${relPath}: broken include("${incRel}") -> file does not exist`)
      }
    }
  }

  // Crawl ESM imports from app.js and verify every `template: '#...'` reference exists in main.html
  const { visited: visitedJs, importIssues } = await collectFrontendJsGraph(appEntryPath)
  issues.push(...importIssues)

  const allJsFiles = await listAllJsFiles(jsDir)
  for (const jsFile of allJsFiles) {
    const relPath = path.relative(projectRoot, jsFile)
    const content = await fs.readFile(jsFile, 'utf8')
    const tplRefRegex = /template\s*:\s*['"]#([^'"]+)['"]/g
    let refMatch = tplRefRegex.exec(content)
    while (refMatch !== null) {
      const refId = refMatch.at(1)
      if (refId && !definedTemplateIds.has(refId)) {
        issues.push(`${relPath}: reference to non-existent template: '#${refId}'`)
      }
      refMatch = tplRefRegex.exec(content)
    }
  }

  const orphanJs = allJsFiles
    .filter((f) => !visitedJs.has(f))
    .map((f) => path.relative(projectRoot, f))
    .sort()

  const allPartials = await listHtmlFiles(partialsDir)
  const orphanPartials = allPartials
    .filter((f) => !includedPartials.has(f))
    .map((f) => path.relative(projectRoot, f))
    .sort()

  return {
    issues,
    orphanJs,
    orphanPartials,
    checkedJsCount: allJsFiles.length,
    checkedHtmlCount: allHtmlFiles.length,
  }
}

module.exports = { auditFrontend }
