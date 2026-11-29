-- Work lane: a hidden model row plus a stable per-conversation lane pin.
ALTER TABLE model_configs ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0, 1));

CREATE TABLE IF NOT EXISTS conversation_lanes (
    conversation_id TEXT PRIMARY KEY,
    lane TEXT NOT NULL CHECK(lane IN ('serve', 'work')),
    model_hash TEXT NOT NULL,
    requested_model_hash TEXT,
    workspace_path TEXT NOT NULL DEFAULT '',
    pinned_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
