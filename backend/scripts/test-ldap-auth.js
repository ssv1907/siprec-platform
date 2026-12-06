// backend/scripts/test-ldap-auth.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Interactive CLI smoke-test for Active Directory LDAPS authentication (`authenticateAdUser`).
 * Accepts login and password via CLI arguments (`argv[2]`, `argv[3]`) or prompts interactively
 * with terminal echo muted during password entry.
 */

import readline from 'node:readline'
import { Writable } from 'node:stream'
import { authenticateAdUser } from '../integrations/ldap-auth.js'

/**
 * Prompts the user on stdin/stdout, optionally suppressing echoed characters for password input.
 *
 * @param {string} question - Prompt text displayed to stdout.
 * @param {Object} [options={}]
 * @param {boolean} [options.silent=false] - Suppress terminal echo after printing the prompt.
 * @returns {Promise<string>}
 */
function promptInput(question, { silent = false } = {}) {
  return new Promise((resolve) => {
    let muted = false

    const mutableOutput = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) {
          process.stdout.write(chunk, encoding)
        }
        callback()
      },
    })

    const rl = readline.createInterface({
      input: process.stdin,
      output: mutableOutput,
      terminal: true,
    })

    rl.question(question, (answer) => {
      rl.close()
      if (silent) {
        process.stdout.write('\n')
      }
      resolve(answer)
    })

    if (silent) {
      muted = true
    }
  })
}

/** Reads AD credentials from CLI args or interactive prompts and verifies LDAPS bind/profile lookup. */
async function main() {
  const login = process.argv.at(2) || (await promptInput('Enter your corporate email or AD login: '))
  const password = process.argv.at(3) || (await promptInput('Enter your AD password: ', { silent: true }))

  console.log(`\nTesting AD authentication (LDAPS 636) for "${login}"...`)
  const profile = await authenticateAdUser(login, password)

  if (!profile) {
    console.error('❌ Authentication failed (incorrect login/email, password, or server is disabled).')
    process.exit(1)
  }

  console.log('✅ Successful login through Active Directory (LDAPS 636)!')
  console.table([profile])
}

main().catch((err) => {
  console.error('\n[TEST-LDAP-AUTH] Connection or TLS error:', err)
  process.exit(1)
})
