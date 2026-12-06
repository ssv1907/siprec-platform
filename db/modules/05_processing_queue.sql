-- db/modules/05_processing_queue.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Module 05: Persistent PostgreSQL job queue (`processing_jobs`) for the background AI worker
-- with lease locking (`worker_id`, `locked_at`), stage telemetry (`stage_timings_ms`),
-- retry accounting, and real-time `call_state_changed` SSE stage notifications.

-- Background AI processing tasks (1:1 with `calls`) claimed via `FOR UPDATE SKIP LOCKED`.
CREATE TABLE processing_jobs (
    id                 BIGSERIAL PRIMARY KEY,
    call_id            BIGINT NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE,
    status             VARCHAR(24) NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'locked', 'completed', 'failed')),
    current_stage      VARCHAR(32) NOT NULL DEFAULT 'diarization'
                       CHECK (current_stage IN ('diarization', 'biometrics', 'asr', 'llm_summary', 'archive', 'done')),
    stage_started_at   TIMESTAMPTZ,
    stage_timings_ms   JSONB NOT NULL DEFAULT '{}'::jsonb,
    thresholds_version VARCHAR(32),
    attempts           INTEGER NOT NULL DEFAULT 0,
    max_attempts       INTEGER NOT NULL DEFAULT 3,
    worker_id          VARCHAR(128),
    locked_at          TIMESTAMPTZ,
    last_error         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Partial index accelerating FIFO/SJF job polling over pending tasks.
CREATE INDEX idx_processing_jobs_queue ON processing_jobs(status, created_at)
    WHERE status = 'pending';

CREATE TRIGGER trg_processing_jobs_updated_at
    BEFORE UPDATE ON processing_jobs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Broadcasts pipeline stage transitions (`diarization`, `biometrics`, `asr`, `llm_summary`, `done`) over SSE.
CREATE OR REPLACE FUNCTION notify_job_stage_changed()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM pg_notify(
        'call_state_changed',
        json_build_object(
            'id', NEW.call_id,
            'job_id', NEW.id,
            'job_status', NEW.status,
            'current_stage', NEW.current_stage,
            'stage_started_at', NEW.stage_started_at
        )::text
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_processing_jobs_notify
    AFTER INSERT OR UPDATE OF status, current_stage, stage_started_at ON processing_jobs
    FOR EACH ROW EXECUTE FUNCTION notify_job_stage_changed();
