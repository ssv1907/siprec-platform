// backend/core/db.js
// Copyright 2026 Sergey Sergeev
// SPDX-License-Identifier: Apache-2.0

/**
 * @fileoverview PostgreSQL connection pool and transaction helpers with `pgvector` support.
 */

import pg from 'pg'
import pgvector from 'pgvector/pg'
import { config } from './config.js'
import { createLogger } from './logger.js'

const { Pool } = pg
const log = createLogger('DB')

/** Shared PostgreSQL connection pool (max 20 clients, 30s idle timeout, 5s connect timeout). */
export const pool = new Pool({
  host: config.db.host,
  port: config.db.port,
  database: config.db.database,
  user: config.db.user,
  password: config.db.password,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
})

// Register pgvector custom types on every new physical connection in the pool
pool.on('connect', (client) => {
  pgvector.registerTypes(client).catch((err) => {
    log.error('Error registering pgvector types on pool connection:', err)
  })
})

pool.on('error', (err) => {
  log.error('Unexpected error from PostgreSQL pool background client:', err)
})

/**
 * Executes a parameterized SQL query using the shared connection pool.
 *
 * @param {string} text - Parameterized SQL statement (e.g., `'SELECT * FROM users WHERE id = $1'`).
 * @param {any[]} [params=[]] - Query bind parameters.
 * @returns {Promise<import('pg').QueryResult>}
 */
export async function query(text, params = []) {
  return pool.query(text, params)
}

/**
 * Runs `callback` inside a database transaction (`BEGIN` / `COMMIT`).
 * Automatically rolls back and rethrows on any error, releasing the client afterward.
 *
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} callback - Transactional unit of work.
 * @returns {Promise<T>}
 */
export async function withTransaction(callback) {
  const client = await pool.connect()
  try {
    // Ensure pgvector types are registered on the dedicated client before running queries
    await pgvector.registerTypes(client)
    await client.query('BEGIN')
    const result = await callback(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch (rollbackErr) {
      log.error('Error executing ROLLBACK transaction:', rollbackErr)
    }
    throw err
  } finally {
    client.release()
  }
}

/** Gracefully drains and closes all connections in the pool. */
export async function closePool() {
  await pool.end()
}
