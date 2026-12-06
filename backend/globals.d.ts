// backend/globals.d.ts
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview Ambient TypeScript type augmentations for `checkJs` validation across the backend:
 * attaches `req.user` to `Express.Request`, `statusCode` to `Error`, and provides a module stub for `drachtio-srf`.
 */

declare global {
  namespace Express {
    interface Request {
      /** Authenticated user payload populated by `requireAuth` / `requireAudioAuth` middleware. */
      user?: any
    }
  }

  interface Error {
    /** Optional HTTP status code consumed by the centralized Express error handler. */
    statusCode?: number
  }
}

declare module 'drachtio-srf' {
  const Srf: any
  export default Srf
}

export {}
