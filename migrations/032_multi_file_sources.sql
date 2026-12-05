-- 032: a print session can hold several source files (PDF, JPG, PNG) that are
-- merged into one PDF before the single print job is created. The merged PDF is
-- stored as an ordinary documents row, so pricing, payment and printing do not change.

CREATE TABLE IF NOT EXISTS session_source_files (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id       UUID NOT NULL REFERENCES print_sessions(id) ON DELETE CASCADE,
    position         INTEGER NOT NULL CHECK (position >= 1),
    original_filename TEXT NOT NULL,
    file_type        TEXT NOT NULL CHECK (file_type IN ('application/pdf', 'image/png', 'image/jpeg')),
    file_size_bytes  BIGINT NOT NULL CHECK (file_size_bytes > 0),
    page_count       INTEGER NOT NULL CHECK (page_count >= 1),
    s3_key           TEXT NOT NULL UNIQUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (session_id, position)
);

CREATE INDEX IF NOT EXISTS idx_session_source_files_session
    ON session_source_files (session_id, position);
