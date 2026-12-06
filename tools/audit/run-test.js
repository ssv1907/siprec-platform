// tools/audit/run-test.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Main CLI runner for the SIPREC AI static analysis and architecture audit suite (`tools/audit/run-test.js`).
 * Orchestrates:
 * 1. TypeScript `tsc --noEmit` (`checkJs`) AST diagnostics across backend and frontend modules.
 * 2. PostgreSQL and CUCM Informix SQL schema loading and query validation.
 * 3. `.env` configuration auditing against `backend/core/config.js`.
 * 4. Frontend Eta template, `include`, HTML tag balance, and ESM import auditing.
 * 5. Backend/frontend dependency graph crawling (`--all`, `<entryFile>`, or `--orphans` dead-code scan).
 */

const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { loadCucmInformixSchema } = require('./cucm-schema.js')
const { auditEnvConfig } = require('./env-auditor.js')
const { auditFrontend } = require('./frontend-auditor.js')
const { crawlDependencyGraph, listAllJsFiles } = require('./graph-crawler.js')
const { loadDatabaseSchema } = require('./schema-loader.js')

const execFileAsync = promisify(execFile)

const AUDIT_ROOT = __dirname
const PROJECT_ROOT = path.resolve(AUDIT_ROOT, '../..')
const BACKEND_DIR = path.join(PROJECT_ROOT, 'backend')
const DB_MODULES_DIR = path.join(PROJECT_ROOT, 'db/modules')
const ENV_PATH = path.join(PROJECT_ROOT, '.env')
const CONFIG_PATH = path.join(BACKEND_DIR, 'core/config.js')
const TSCONFIG_PATH = path.join(PROJECT_ROOT, 'tsconfig.json')
const TSC_BIN = path.join(AUDIT_ROOT, 'node_modules/.bin/tsc')

const EXTERNAL_SQL_FILES = new Set([path.join(BACKEND_DIR, 'integrations/cucm-axl.js'), path.join(BACKEND_DIR, 'queries/cucm-read-queries.js'), path.join(BACKEND_DIR, 'queries/cucm-recording-queries.js'), path.join(BACKEND_DIR, 'helpers/cucm-sql.js'), path.join(BACKEND_DIR, 'modules/employees/cucmReadQueries.js')])

/**
 * Runs `tsc --noEmit` across the project using `tsconfig.json` and returns filtered diagnostic lines.
 *
 * @returns {Promise<string[]>}
 */
async function runTypeScriptDiagnostics() {
  try {
    await fs.access(TSC_BIN)
  } catch {
    return [`TypeScript compiler not found: ${TSC_BIN}. Run npm install in tools/audit/`]
  }

  try {
    await execFileAsync(TSC_BIN, ['--noEmit', '--pretty', 'false', '-p', TSCONFIG_PATH], {
      cwd: PROJECT_ROOT,
      maxBuffer: 10 * 1024 * 1024,
    })
    return []
  } catch (/** @type {any} */ err) {
    const rawOutput = `${err.stdout || ''}\n${err.stderr || ''}`.trim()
    if (!rawOutput) {
      return [`Failed to run tsc: ${err.message}`]
    }

    return rawOutput
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !l.includes('error TS7016:'))
  }
}

/**
 * Discovers all existing backend server, SIPREC ingest, worker, script, and module runner entry points.
 *
 * @returns {Promise<string[]>}
 */
async function discoverBackendEntryPoints() {
  const scriptsDir = path.join(BACKEND_DIR, 'scripts')
  /** @type {string[]} */
  let scriptEntries = []
  try {
    scriptEntries = (await fs.readdir(scriptsDir)).filter((f) => f.endsWith('.js')).map((f) => path.join(scriptsDir, f))
  } catch {
    scriptEntries = []
  }

  const modulesDir = path.join(BACKEND_DIR, 'modules')
  /** @type {string[]} */
  let moduleRunnerEntries = []
  try {
    const moduleDirs = await fs.readdir(modulesDir, { withFileTypes: true })
    moduleRunnerEntries = moduleDirs.filter((d) => d.isDirectory()).map((d) => path.join(modulesDir, d.name, 'runner.js'))
  } catch {
    moduleRunnerEntries = []
  }

  const candidates = [path.join(BACKEND_DIR, 'server.js'), path.join(BACKEND_DIR, 'siprec/ingest.js'), path.join(BACKEND_DIR, 'worker/processor.js'), path.join(BACKEND_DIR, 'modules/siprec/ingest.js'), path.join(BACKEND_DIR, 'modules/worker/processor.js'), ...scriptEntries, ...moduleRunnerEntries]

  /** @type {string[]} */
  const existing = []
  for (const candidate of candidates) {
    try {
      await fs.access(candidate)
      existing.push(candidate)
    } catch {
      // Skip non-existent candidate entry point
    }
  }

  return existing
}

/**
 * Prints per-file audit results and sets `process.exitCode = 1` if any issues were detected.
 *
 * @param {Array<{ file: string, issues: string[] }>} report
 * @param {number} [initialIssuesCount=0]
 * @returns {void}
 */
function printReport(report, initialIssuesCount = 0) {
  let totalIssues = initialIssuesCount

  for (const item of report) {
    if (item.issues.length === 0) {
      console.log(`✅ ${item.file}`)
    } else {
      totalIssues += item.issues.length
      console.log(`❌ ${item.file}`)
      for (const iss of item.issues) {
        console.log(`   -> ${iss}`)
      }
    }
  }

  console.log(`\nTotal issues found: ${totalIssues}`)
  if (totalIssues > 0) {
    process.exitCode = 1
  }
}

/**
 * CLI entrypoint executing AST, SQL, `.env`, frontend, and dependency graph checks.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const arg = (process.argv.at(2) || '').trim()
  if (!arg) {
    console.error('Usage:')
    console.error('  node tools/audit/run-test.js backend/server.js   # audit a specific entry module')
    console.error('  node tools/audit/run-test.js --all               # full audit (AST + .env + SQL + Frontend)')
    console.error('  node tools/audit/run-test.js --orphans           # find unused/orphaned files')
    process.exit(1)
  }

  const tsIssues = await runTypeScriptDiagnostics()
  if (tsIssues.length > 0) {
    console.log(`❌ TypeScript AST check (${tsIssues.length}):`)
    for (const iss of tsIssues) {
      console.log(`   -> ${iss}`)
    }
  } else {
    console.log('✅ TypeScript AST check (backend + frontend, typos, calls, types): OK')
  }

  const schema = await loadDatabaseSchema(DB_MODULES_DIR)
  const cucmSchema = loadCucmInformixSchema()
  console.log(`✅ Loaded PostgreSQL tables: ${schema.size}, CUCM Informix tables: ${cucmSchema.size}`)

  const envIssues = await auditEnvConfig(CONFIG_PATH, ENV_PATH)
  if (envIssues.length > 0) {
    console.log('\n⚠️  Configuration issues (.env):')
    for (const iss of envIssues) {
      console.log(`   - ${iss}`)
    }
  } else {
    console.log('✅ .env check (required config.js variables): OK')
  }

  const frontendAudit = await auditFrontend(PROJECT_ROOT)
  if (frontendAudit.issues.length > 0) {
    console.log(`❌ Frontend check (templates, includes, HTML tag balance, imports — ${frontendAudit.issues.length}):`)
    for (const iss of frontendAudit.issues) {
      console.log(`   -> ${iss}`)
    }
  } else {
    console.log(`✅ Frontend check (JS=${frontendAudit.checkedJsCount}, HTML=${frontendAudit.checkedHtmlCount}): OK`)
  }

  if (arg === '--orphans') {
    const entryPoints = await discoverBackendEntryPoints()
    const { visited } = await crawlDependencyGraph(entryPoints, {
      projectRoot: PROJECT_ROOT,
      schema,
      externalSqlFiles: EXTERNAL_SQL_FILES,
    })

    const allBackendFiles = await listAllJsFiles(BACKEND_DIR)
    const backendOrphans = allBackendFiles
      .filter((f) => !visited.has(f))
      .map((f) => path.relative(PROJECT_ROOT, f))
      .sort()

    const allOrphans = [...backendOrphans, ...frontendAudit.orphanJs, ...frontendAudit.orphanPartials]

    console.log(`\nChecked files in backend graph: ${visited.size}, frontend JS: ${frontendAudit.checkedJsCount}, HTML: ${frontendAudit.checkedHtmlCount}`)
    if (allOrphans.length === 0) {
      console.log('✅ No unused (orphaned) files found in backend/ or frontend/.')
    } else {
      console.log(`\n🗑️  Found unused (orphaned) files (${allOrphans.length}):`)
      for (const orphan of allOrphans) {
        console.log(`   - ${orphan}`)
      }
    }
    return
  }

  const entryFiles = arg === '--all' ? await discoverBackendEntryPoints() : [path.resolve(process.cwd(), arg)]

  const { report } = await crawlDependencyGraph(entryFiles, {
    projectRoot: PROJECT_ROOT,
    schema,
    externalSqlFiles: EXTERNAL_SQL_FILES,
  })

  console.log(`\nChecked files in dependency chain: ${report.length}\n`)
  printReport(report, tsIssues.length + envIssues.length + frontendAudit.issues.length)
}

main().catch((err) => {
  console.error('[AUDIT] Critical error:', err)
  process.exit(1)
})
