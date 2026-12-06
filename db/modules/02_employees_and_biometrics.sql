-- db/modules/02_employees_and_biometrics.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Module 02: Corporate employee directory, CUCM SIP phone/softphone endpoints,
-- and 256-dimensional speaker voiceprint embeddings (`pgvector` HNSW cosine index).

-- Corporate employees synchronized from CUCM / Active Directory with Rolling Enrollment progress tracking.
CREATE TABLE employees (
    id                  BIGSERIAL PRIMARY KEY,
    cucm_userid         VARCHAR(128) UNIQUE,
    ad_username         VARCHAR(128) UNIQUE,
    full_name           VARCHAR(255) NOT NULL,
    department          VARCHAR(255),
    email               VARCHAR(255),
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    deactivated_at      TIMESTAMPTZ,
    is_permanent_rec    BOOLEAN NOT NULL DEFAULT FALSE,
    is_shadow_enroll    BOOLEAN NOT NULL DEFAULT FALSE,
    enrollment_status   VARCHAR(32) NOT NULL DEFAULT 'pending'
                        CHECK (enrollment_status IN ('pending', 'enrolling', 'enrolled', 'permanent')),
    enrolled_calls_cnt  INTEGER NOT NULL DEFAULT 0,
    clean_speech_sec    NUMERIC(10, 2) NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_employees_is_active ON employees(is_active);

CREATE INDEX idx_employees_enrollment_status ON employees(enrollment_status);

CREATE TRIGGER trg_employees_updated_at
    BEFORE UPDATE ON employees
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- CUCM phone/softphone line appearances (`device_name`, `dn`) and pre-override recording snapshots.
CREATE TABLE employee_endpoints (
    id                        BIGSERIAL PRIMARY KEY,
    employee_id               BIGINT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    device_name               VARCHAR(64) NOT NULL,
    dn                        VARCHAR(32) NOT NULL,
    line_index                INTEGER NOT NULL DEFAULT 1,
    rec_flag                  INTEGER NOT NULL DEFAULT 0,
    rec_profile_uuid          VARCHAR(64),
    rec_profile_name          VARCHAR(128),
    rec_media_source          INTEGER NOT NULL DEFAULT 0,
    original_rec_flag         INTEGER,
    original_rec_profile_uuid VARCHAR(64),
    original_rec_media_source INTEGER,
    last_sync_error           TEXT,
    is_rec_overridden         BOOLEAN NOT NULL DEFAULT FALSE,
    is_active                 BOOLEAN NOT NULL DEFAULT TRUE,
    last_synced_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (device_name, dn)
);

CREATE INDEX idx_employee_endpoints_employee_id ON employee_endpoints(employee_id);

CREATE INDEX idx_employee_endpoints_dn ON employee_endpoints(dn);

CREATE INDEX idx_employee_endpoints_device_name ON employee_endpoints(device_name);

CREATE TRIGGER trg_employee_endpoints_updated_at
    BEFORE UPDATE ON employee_endpoints
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Speaker voiceprint centroids (256-dim WeSpeaker / Sherpa-ONNX embeddings) with draft & quality telemetry.
CREATE TABLE voiceprints (
    id                   BIGSERIAL PRIMARY KEY,
    employee_id          BIGINT NOT NULL UNIQUE REFERENCES employees(id) ON DELETE CASCADE,
    embedding            VECTOR(256) NOT NULL,
    samples_count        INTEGER NOT NULL DEFAULT 1,
    total_speech_sec     NUMERIC(10, 2) NOT NULL DEFAULT 0,
    is_draft             BOOLEAN NOT NULL DEFAULT FALSE,
    quality_score        NUMERIC(5, 2) NOT NULL DEFAULT 0,
    avg_intra_similarity NUMERIC(5, 4) NOT NULL DEFAULT 0,
    sample_rate          INTEGER NOT NULL DEFAULT 8000,
    codec                VARCHAR(32) NOT NULL DEFAULT 'g711',
    thresholds_version   VARCHAR(32) NOT NULL DEFAULT 'v2.0-8k-g711',
    last_updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Approximate nearest-neighbor cosine similarity index for 1:N speaker identification and duplicate detection.
CREATE INDEX idx_voiceprints_embedding_hnsw
    ON voiceprints USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
