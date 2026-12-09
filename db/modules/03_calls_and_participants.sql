-- db/modules/03_calls_and_participants.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Module 03: Call session records (`calls`), resolved call participants (`call_participants`),
-- and real-time PostgreSQL `LISTEN/NOTIFY` trigger (`call_state_changed`) powering frontend SSE streams.

-- Master call record tracking SIPREC session correlation, audio file paths, processing lifecycle, and LLM summaries.
CREATE TABLE calls (
    id                  BIGSERIAL PRIMARY KEY,
    siprec_session_id   VARCHAR(128) NOT NULL UNIQUE,
    cucm_call_id        VARCHAR(128),
    cms_call_id         VARCHAR(128),
    cms_space_uri       VARCHAR(255),
    call_type           VARCHAR(24) NOT NULL DEFAULT '1on1'
                        CHECK (call_type IN ('1on1', 'conference')),
    caller_dn           VARCHAR(64),
    callee_dn           VARCHAR(64),
    started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at            TIMESTAMPTZ,
    duration_sec        NUMERIC(10, 2) NOT NULL DEFAULT 0,
    audio_size_bytes    BIGINT,
    status              VARCHAR(32) NOT NULL DEFAULT 'recording'
                        CHECK (status IN ('recording', 'queued', 'processing', 'completed', 'failed', 'deduplicated')),
    has_former_employee BOOLEAN NOT NULL DEFAULT FALSE,
    work_wav_path       TEXT,
    archive_mp3_path    TEXT,
    summary_markdown    TEXT,
    protocol_json       JSONB,
    detected_language   VARCHAR(16),
    error_message       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_calls_started_at ON calls(started_at DESC);
CREATE INDEX idx_calls_status ON calls(status);
CREATE INDEX idx_calls_caller_dn ON calls(caller_dn);
CREATE INDEX idx_calls_callee_dn ON calls(callee_dn);
CREATE INDEX idx_calls_cms_call_id ON calls(cms_call_id);
CREATE INDEX idx_calls_former_emp ON calls(has_former_employee) WHERE has_former_employee = TRUE;

CREATE TRIGGER trg_calls_updated_at
    BEFORE UPDATE ON calls
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Broadcasts JSON call state deltas on PostgreSQL `call_state_changed` channel for Express SSE subscribers.
CREATE OR REPLACE FUNCTION notify_call_state_changed()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM pg_notify(
        'call_state_changed',
        json_build_object(
            'id', NEW.id,
            'siprec_session_id', NEW.siprec_session_id,
            'call_type', NEW.call_type,
            'caller_dn', NEW.caller_dn,
            'callee_dn', NEW.callee_dn,
            'status', NEW.status,
            'has_former_employee', NEW.has_former_employee,
            'started_at', NEW.started_at,
            'ended_at', NEW.ended_at,
            'duration_sec', NEW.duration_sec
        )::text
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_calls_notify
    AFTER INSERT OR UPDATE OF status, has_former_employee ON calls
    FOR EACH ROW EXECUTE FUNCTION notify_call_state_changed();

-- Individual speaker/participant slots linked to a call, with attribution source and biometric similarity score.
CREATE TABLE call_participants (
    id                  BIGSERIAL PRIMARY KEY,
    call_id             BIGINT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
    employee_id         BIGINT REFERENCES employees(id) ON DELETE SET NULL,
    channel_role        VARCHAR(16) NOT NULL CHECK (channel_role IN ('near_end', 'far_end', 'mixed')),
    speaker_label       VARCHAR(64) NOT NULL,
    sip_aor             VARCHAR(255),
    device_name         VARCHAR(64),
    display_name        VARCHAR(255),
    is_former_employee  BOOLEAN NOT NULL DEFAULT FALSE,
    identification_src  VARCHAR(32) NOT NULL DEFAULT 'unknown'
                        CHECK (identification_src IN ('siprec_xml', 'cms_api', 'biometrics', 'manual', 'unknown')),
    similarity_score    NUMERIC(5, 4),
    speech_duration_sec NUMERIC(10, 2) NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_call_participants_call_id ON call_participants(call_id);
CREATE INDEX idx_call_participants_employee_id ON call_participants(employee_id);

-- Maps Cisco CME / IOS-XE voice gateway IP addresses to E.164/DID dialplan prefixes.
CREATE TABLE cme_gateways (
    id              BIGSERIAL PRIMARY KEY,
    gateway_ip      VARCHAR(64) NOT NULL UNIQUE,
    dialplan_prefix VARCHAR(32) NOT NULL,
    extension_len   SMALLINT NOT NULL DEFAULT 3 CHECK (extension_len BETWEEN 2 AND 6),
    description     VARCHAR(255),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_cme_gateways_updated_at
    BEFORE UPDATE ON cme_gateways
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

