-- TraceWhy durable schema (§15 entities of record; Task 20).
-- Conventions: all timestamps are UTC RFC 3339 TEXT; booleans are SQLite
-- INTEGER 0/1; decimal values are exact TEXT; hashes are lowercase hex TEXT;
-- JSON documents (sanitized params, stage timestamps, stored byte keys) are
-- TEXT holding RFC 8785 canonical JSON.
-- The `_migrations` ledger itself is created by `migrate()` before any
-- migration file runs; it is not part of this file.

CREATE TABLE runs (
  run_id               TEXT PRIMARY KEY,
  schedule_tick        TEXT NOT NULL,
  scheduled_at         TEXT NOT NULL,
  trigger_type         TEXT NOT NULL,
  idempotency_key      TEXT NOT NULL UNIQUE,
  target_config_hash   TEXT NOT NULL,
  mode                 TEXT NOT NULL CHECK (mode IN ('LIVE', 'REPLAY')),
  -- §2 demo/production profile (Task 22): production default; 'demo' only on
  -- the manual-trigger demo surface.
  profile              TEXT NOT NULL DEFAULT 'production'
                       CHECK (profile IN ('production', 'demo')),
  replay_of_run_id     TEXT REFERENCES runs (run_id),
  stage                TEXT NOT NULL CHECK (
    stage IN (
      'TRIGGERED', 'RESOLVED', 'ACQUIRED_BASE', 'MOVE_CLASSIFIED',
      'ACQUIRED_WINDOW', 'VERIFIED', 'CLASSIFIED', 'NARRATED', 'PUBLISHED',
      'COMPLETED', 'RECOVERING'
    )
  ),
  lifecycle            TEXT NOT NULL CHECK (lifecycle IN ('RUNNING', 'SUCCEEDED', 'FAILED')),
  -- A TerminalFailure exists only when the lifecycle is FAILED (§6).
  terminal_failure     TEXT CHECK (
    (terminal_failure IS NULL OR lifecycle = 'FAILED') AND
    terminal_failure IN (
      'IDENTITY_MISMATCH', 'POOL_UNSUPPORTED', 'STALE_DATA',
      'COVERAGE_INSUFFICIENT', 'THIN_LIQUIDITY', 'RPC_UNVERIFIED',
      'DEPENDENCY_UNAVAILABLE', 'INTERNAL_ERROR'
    )
  ),
  retry_disposition    TEXT CHECK (
    retry_disposition IN (
      'DUPLICATE_NO_PUBLISH', 'RESUME', 'RECOVER', 'SKIP_MISSED',
      'NEW_TICK_PUBLISH'
    )
  ),
  -- §5 rule 2: each completed stage persists its stage hash before advancing
  -- (canonical JSON map RunStage -> hash; Task 36's stage machine).
  stage_hashes         TEXT,
  narration_status     TEXT CHECK (
    narration_status IN ('LLM_ACCEPTED', 'LLM_REJECTED', 'FALLBACK')
  ),
  sufficiency_verdict  TEXT CHECK (
    sufficiency_verdict IN ('CONTEXT_SUFFICIENT', 'INSUFFICIENT_EVIDENCE', 'NOT_EVALUATED')
  ),
  stage_timestamps     TEXT,
  started_at           TEXT,
  completed_at         TEXT,
  lease_owner          TEXT,
  lease_acquired_at    TEXT,
  lease_expires_at     TEXT,
  previous_run_id      TEXT REFERENCES runs (run_id),
  supersedes_run_id    TEXT REFERENCES runs (run_id),
  graph_hash           TEXT,
  note_hash            TEXT,
  run_hash             TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE INDEX runs_schedule_tick_idx ON runs (schedule_tick);

CREATE TABLE acquisitions (
  call_id               TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES runs (run_id),
  endpoint_template     TEXT NOT NULL,
  sanitized_params      TEXT NOT NULL,
  request_started_at    TEXT NOT NULL,
  request_completed_at  TEXT,
  http_status           INTEGER,
  attempts              INTEGER NOT NULL DEFAULT 1,
  retry_after_seconds   INTEGER,
  data_as_of            TEXT,
  raw_sha256            TEXT,
  canonical_sha256      TEXT,
  response_bytes        INTEGER,
  schema_version        TEXT,
  missing_reason        TEXT,
  truncation_cursor     TEXT,
  truncated             INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL
);

CREATE INDEX acquisitions_run_id_idx ON acquisitions (run_id);

-- Content-addressed byte store. Raw licensed bodies live here with
-- visibility = 'private'; they are never referenced by serving code.
CREATE TABLE artifacts (
  sha256       TEXT PRIMARY KEY,
  bytes        BLOB NOT NULL,
  content_type TEXT NOT NULL,
  visibility   TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
  created_at   TEXT NOT NULL
);

-- Serving projection (SPEC-BE §18): self-contained bytes served by the SSR app
-- through the read-scope credential. The immutable kinds (manifest, graph,
-- note) and the publisher-generated sparkline SVG are content-addressed copies
-- written by the publisher; delivery is one mutable row per run rewritten by
-- the delivery worker.
CREATE TABLE public_artifacts (
  run_id        TEXT NOT NULL REFERENCES runs (run_id),
  artifact_kind TEXT NOT NULL CHECK (
    artifact_kind IN ('manifest', 'graph', 'note', 'delivery', 'sparkline')
  ),
  bytes         BLOB NOT NULL,
  sha256        TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, artifact_kind)
);

CREATE TABLE publications (
  publication_hash          TEXT PRIMARY KEY,
  published_run_id          TEXT NOT NULL UNIQUE REFERENCES runs (run_id),
  note_hash                 TEXT NOT NULL,
  graph_hash                TEXT NOT NULL,
  run_hash                  TEXT NOT NULL,
  previous_publication_hash TEXT REFERENCES publications (publication_hash),
  stored_keys               TEXT NOT NULL,
  supersedes_run_id         TEXT REFERENCES runs (run_id),
  published_at              TEXT NOT NULL
);

-- Delivery state lives entirely outside the scheduler's lease/run state
-- machine (§15 Delivery): one delivery per qualifying run, rewritten by the
-- delivery worker's retries.
CREATE TABLE deliveries (
  delivery_id     TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL UNIQUE REFERENCES runs (run_id),
  channel         TEXT NOT NULL CHECK (channel = 'TELEGRAM'),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('PENDING', 'SENT', 'FAILED')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  terminal_at     TEXT,
  failure_reason  TEXT,
  permalink       TEXT,
  run_hash_short  TEXT,
  note_hash_short TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX deliveries_pending_idx ON deliveries (delivery_status, next_attempt_at);

CREATE TABLE skipped_ticks (
  tick_key     TEXT PRIMARY KEY,
  scheduled_at TEXT NOT NULL,
  recorded_at  TEXT NOT NULL
);

-- Single-row scheduler state (§15 SchedulerState); the CHECK pins the table
-- to exactly one row.
CREATE TABLE scheduler_state (
  state_id                    INTEGER PRIMARY KEY CHECK (state_id = 1),
  config_hash                 TEXT NOT NULL,
  next_due_tick               TEXT NOT NULL,
  last_completed_tick         TEXT,
  active_run_id               TEXT REFERENCES runs (run_id),
  lease_owner                 TEXT,
  lease_expires_at            TEXT,
  last_accepted_graph_hash    TEXT,
  last_publication_hash       TEXT,
  last_sufficient_run_id      TEXT,
  last_sufficient_run_at      TEXT,
  duplicate_suppressed_count  INTEGER NOT NULL DEFAULT 0,
  restart_recovery_count      INTEGER NOT NULL DEFAULT 0,
  replay_count                INTEGER NOT NULL DEFAULT 0,
  duplicate_publication_count INTEGER NOT NULL DEFAULT 0,
  schema_version              TEXT NOT NULL,
  updated_at                  TEXT NOT NULL
);

CREATE TABLE freshness_samples (
  sample_id               INTEGER PRIMARY KEY,
  run_id                  TEXT NOT NULL REFERENCES runs (run_id),
  field_group             TEXT NOT NULL,
  provider_timestamp      TEXT,
  acquisition_at          TEXT NOT NULL,
  measured_lag_seconds    REAL,
  applicable_limit_seconds REAL NOT NULL,
  p50_seconds             REAL,
  p95_seconds             REAL,
  proxy_timestamp         INTEGER NOT NULL DEFAULT 0,
  passed                  INTEGER NOT NULL,
  candle_open_time        TEXT,
  candle_close_time       TEXT,
  expected_row_index      INTEGER,
  explicit_empty          INTEGER,
  contiguity_result       TEXT,
  requested_rows          INTEGER,
  returned_rows           INTEGER,
  ineligible_rows         INTEGER,
  eligible_rows           INTEGER,
  prior_close_time        TEXT,
  created_at              TEXT NOT NULL
);

CREATE INDEX freshness_samples_run_id_idx ON freshness_samples (run_id);
