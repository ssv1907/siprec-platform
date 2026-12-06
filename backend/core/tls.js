// backend/core/tls.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Side-effect module that configures Node's global `fetch` (`undici`) dispatcher
 * to trust the host OS CA certificate bundle (`/etc/ssl/certs/ca-certificates.crt`).
 *
 * Node.js uses its own compiled-in root store by default, ignoring custom enterprise CAs
 * installed via `update-ca-certificates` (required for internal CUCM, CMS, and LDAPS TLS endpoints).
 * Import this module once at application startup before making any outbound HTTPS requests.
 */

import fs from 'node:fs'
import { Agent, setGlobalDispatcher } from 'undici'

const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt'

// Override the default Undici dispatcher only on Linux hosts where the system CA bundle exists
if (fs.existsSync(SYSTEM_CA_BUNDLE)) {
  const ca = fs.readFileSync(SYSTEM_CA_BUNDLE)

  setGlobalDispatcher(
    new Agent({
      connect: {
        ca,
        rejectUnauthorized: true,
      },
    }),
  )
}
