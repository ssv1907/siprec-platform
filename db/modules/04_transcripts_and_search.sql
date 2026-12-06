-- db/modules/04_transcripts_and_search.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Module 04: Utterance-level call transcripts (`transcript_segments`) with Russian full-text
-- generated `TSVECTOR` column, GIN search index, and manual edit/translation tracking.

-- Timestamped ASR transcript utterances linked to speaker slots (`participant_id`).
CREATE TABLE transcript_segments (
    id                BIGSERIAL PRIMARY KEY,
    call_id           BIGINT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
    participant_id    BIGINT REFERENCES call_participants(id) ON DELETE SET NULL,
    segment_index     INTEGER NOT NULL,
    start_sec         NUMERIC(10, 3) NOT NULL,
    end_sec           NUMERIC(10, 3) NOT NULL,
    raw_asr_text      TEXT NOT NULL,
    edited_text       TEXT NOT NULL,
    translated_text   TEXT,
    avg_logprob       NUMERIC(6, 4),
    is_overlap        BOOLEAN NOT NULL DEFAULT FALSE,
    is_low_confidence BOOLEAN NOT NULL DEFAULT FALSE,
    is_manually_fixed BOOLEAN NOT NULL DEFAULT FALSE,
    search_vector     TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('russian', COALESCE(edited_text, ''))
    ) STORED,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_transcript_segments_call_id ON transcript_segments(call_id, start_sec);
CREATE INDEX idx_transcript_segments_search_gin ON transcript_segments USING GIN(search_vector);

CREATE TRIGGER trg_transcript_segments_updated_at
    BEFORE UPDATE ON transcript_segments
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

