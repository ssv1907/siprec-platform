-- db/schema.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Master PostgreSQL database schema entrypoint executed via `psql -f db/schema.sql`.
-- Applies all modular DDL scripts inside a single atomic transaction using relative `\ir` includes:
--   01: Extensions (`vector`, `pg_trgm`, `unaccent`) and trigger/search helper functions
--   02: Employees, CUCM SIP endpoints, voiceprints (`pgvector`), and enrollment samples
--   03: Call records, participants, and real-time `LISTEN/NOTIFY` state triggers
--   04: Full-text/trigram transcript segments and call-level `search_tsv` synchronization
--   05: Background AI worker job queue (`processing_jobs`)
--   06: RBAC users, supervisor-employee ACL links, audit log, and JSONB `platform_settings`

BEGIN;

\ir modules/01_extensions_and_helpers.sql
\ir modules/02_employees_and_biometrics.sql
\ir modules/03_calls_and_participants.sql
\ir modules/04_transcripts_and_search.sql
\ir modules/05_processing_queue.sql
\ir modules/06_rbac_and_audit.sql

COMMIT;
