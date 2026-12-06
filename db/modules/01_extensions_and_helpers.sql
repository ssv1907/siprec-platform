-- db/modules/01_extensions_and_helpers.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Module 01: Core PostgreSQL extensions, reusable trigger functions, and global JSONB `platform_settings` table.
-- Extensions:
--   - `vector` (pgvector): 192-dimensional speaker embedding storage and cosine similarity operators (`<=>`).
--   - `pg_trgm`: Trigram GIN indexing for fast substring `ILIKE` search across transcripts and metadata.
--   - `pgcrypto`: Cryptographic helpers (`gen_random_uuid()`, hashing).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Trigger helper automatically refreshing `updated_at = NOW()` on row modifications.
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Guard trigger enforcing append-only immutability on `audit_logs` (blocks UPDATE and DELETE).
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Entries in the audit_logs table are immutable (Immutable Audit Log)';
END;
$$ LANGUAGE plpgsql;

-- Key-value JSONB configuration store for runtime AI settings, CUCM bridge caches, and enrollment queues.
CREATE TABLE IF NOT EXISTS platform_settings (
    key         VARCHAR(100) PRIMARY KEY,
    value       JSONB NOT NULL DEFAULT '{}'::jsonb,
    description TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by  VARCHAR(150)
);

CREATE TRIGGER trg_platform_settings_updated_at
    BEFORE UPDATE ON platform_settings
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Seed default legacy auto-enrollment configuration if not already present.
INSERT INTO platform_settings (key, value, description)
VALUES (
    'auto_enrollment',
    '{"enabled": false, "max_employees": 20, "recording_profile_uuid": "", "recording_profile_name": "", "target_calls_cnt": 5}'::jsonb,
    'Settings for automatic enrollment of voice recordings through CUCM Recording Profile'
)
ON CONFLICT (key) DO NOTHING;

