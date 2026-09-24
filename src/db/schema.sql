-- Canonical schema for general-jobs-index — the single source of truth for the D1 layout.
--
-- Applied by `applySchema` (src/db/schema.ts) and, for the remote database, by
-- `wrangler d1 execute general-jobs-index --remote --file src/db/schema.sql`.
-- Every statement is IF-NOT-EXISTS, so re-applying is idempotent.
--
-- Provenance: column semantics for `jobs`, `job_observations`, `changes`,
-- `refresh_runs`, `canonical_source_snapshots`, `canonical_snapshot_members`,
-- `canonical_snapshot_applications` and `fragile_job_misses` are ported from
-- oh-shi (MIT) `db/schema.ts` + `lib/data.ts` (`initializeDatabase`) @ fd0b8cc.
-- Dropped at port time: the three social-presence columns and their two CHECKs,
-- the `companies`/`company_id` soft references, and the observation ranking
-- column (decision #68). Added by this project: `board_id`, `sector`,
-- `geography_status`, `apply_url`, `created_at`, `updated_at` on `jobs`
-- (architecture.md §4.1), and the `board_sources`/`board_runs`/`ingestion_runs`/
-- `signals`/`promotions` receipt tables (§4.1, decision #25/#26).
--
-- Defaults note: NOT NULL columns carry defaults so that an insert supplying
-- only the primary key reaches the identity indexes (SQLite checks NOT NULL
-- before a duplicate-key conflict) — the frozen duplicate-id evidence for
-- stable job IDs depends on the UNIQUE error shape. No writer relies on a
-- default value: the persistence layer always binds every column explicitly.

-- ---------------------------------------------------------------------------
-- jobs: canonical posting rows. `status` is `open|closed`; confirmed-closed
-- rows are RETAINED with `closed_at` set. `id` is identity-derived once and
-- never changes (provider/source/external identity).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  external_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  board_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  description TEXT,
  location TEXT NOT NULL DEFAULT '',
  remote_status TEXT NOT NULL DEFAULT '',
  employment_type TEXT NOT NULL DEFAULT '',
  role_family TEXT NOT NULL DEFAULT '',
  compensation TEXT NOT NULL DEFAULT '',
  canonical_url TEXT NOT NULL DEFAULT '' UNIQUE,
  apply_url TEXT NOT NULL DEFAULT '',
  raw_url TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  discovery_channel TEXT NOT NULL DEFAULT 'public_ats',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_at TEXT,
  published_at TEXT,
  source_updated_at TEXT,
  first_seen_at TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL DEFAULT '',
  last_verified_at TEXT NOT NULL DEFAULT '',
  sector TEXT NOT NULL DEFAULT 'Other',
  geography_status TEXT NOT NULL DEFAULT 'us_location' CHECK (
    geography_status IN ('us_location', 'remote_us', 'remote_unspecified_global')
  ),
  evidence_url TEXT NOT NULL DEFAULT '',
  parser_version TEXT NOT NULL DEFAULT '',
  snapshot_run_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS jobs_provider_identity_idx
  ON jobs(provider, source_id, external_id);
CREATE INDEX IF NOT EXISTS jobs_board_status_idx ON jobs(board_id, status);
CREATE INDEX IF NOT EXISTS jobs_source_status_idx ON jobs(provider, source_id, status);
CREATE INDEX IF NOT EXISTS jobs_sector_status_idx ON jobs(sector, status);
CREATE INDEX IF NOT EXISTS jobs_first_seen_idx ON jobs(first_seen_at);

-- ---------------------------------------------------------------------------
-- jobs_fts: FTS5 over title + summary + location, `porter unicode61` (stemming:
-- "nursing" matches "nurse"). rowid-aligned with jobs.rowid; the triggers below
-- keep the index in sync on insert/update/delete.
-- ---------------------------------------------------------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS jobs_fts USING fts5(
  title,
  summary,
  location,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS jobs_fts_insert AFTER INSERT ON jobs BEGIN
  INSERT INTO jobs_fts(rowid, title, summary, location)
  VALUES (new.rowid, new.title, new.summary, new.location);
END;

CREATE TRIGGER IF NOT EXISTS jobs_fts_update AFTER UPDATE ON jobs BEGIN
  DELETE FROM jobs_fts WHERE rowid = old.rowid;
  INSERT INTO jobs_fts(rowid, title, summary, location)
  VALUES (new.rowid, new.title, new.summary, new.location);
END;

CREATE TRIGGER IF NOT EXISTS jobs_fts_delete AFTER DELETE ON jobs BEGIN
  DELETE FROM jobs_fts WHERE rowid = old.rowid;
END;

-- ---------------------------------------------------------------------------
-- job_observations: per-source-identity observation rows. History accumulates;
-- job identity is never mutated by an observation. One row per
-- (provider, source_id, external_id).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_observations (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  external_id TEXT NOT NULL DEFAULT '',
  canonical_url TEXT NOT NULL DEFAULT '',
  normalized_canonical_url TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  employment_type TEXT NOT NULL DEFAULT '',
  description TEXT,
  summary TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  first_seen_at TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL DEFAULT '',
  last_verified_at TEXT NOT NULL DEFAULT '',
  closed_at TEXT,
  raw_url TEXT NOT NULL DEFAULT '',
  evidence_url TEXT NOT NULL DEFAULT '',
  parser_version TEXT NOT NULL DEFAULT '',
  snapshot_run_id TEXT NOT NULL DEFAULT '',
  match_method TEXT NOT NULL DEFAULT 'new' CHECK (
    match_method IN ('new', 'stable_id', 'canonical_url', 'high_confidence', 'backfill')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS job_observations_source_identity_idx
  ON job_observations(provider, source_id, external_id);
CREATE INDEX IF NOT EXISTS job_observations_job_status_idx
  ON job_observations(job_id, status);
CREATE INDEX IF NOT EXISTS job_observations_normalized_url_idx
  ON job_observations(normalized_canonical_url);
CREATE INDEX IF NOT EXISTS job_observations_source_status_idx
  ON job_observations(provider, source_id, status);

-- ---------------------------------------------------------------------------
-- changes: change events keyed (occurred_at, id); `id` is the deterministic
-- `changeEventId` (short kinds open|close|update), `change_type` is the long
-- enum. Inserts are INSERT OR IGNORE, so a retried event cannot duplicate.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS changes (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL DEFAULT 'job',
  entity_id TEXT NOT NULL DEFAULT '',
  change_type TEXT NOT NULL CHECK (
    change_type IN ('job_opened', 'job_closed', 'job_updated')
  ),
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS changes_occurred_idx ON changes(occurred_at DESC);
CREATE INDEX IF NOT EXISTS changes_occurred_id_idx ON changes(occurred_at, id);

-- ---------------------------------------------------------------------------
-- signals: discovery leads carrying per-lead hiring evidence. LCA/visa filing
-- records land HERE as employer leads — never as job rows.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('lca_filing', 'sector_directory', 'open_dataset', 'cleared_index', 'manual')
  ),
  evidence_url TEXT NOT NULL DEFAULT '',
  employer TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL DEFAULT '',
  sector TEXT NOT NULL DEFAULT 'Other',
  role_function TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  collected_at TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS signals_source_idx ON signals(source_id, collected_at);
CREATE INDEX IF NOT EXISTS signals_domain_idx ON signals(domain);

-- ---------------------------------------------------------------------------
-- promotions: lead → verified employer/board transitions.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS promotions (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL DEFAULT '',
  board_id TEXT NOT NULL DEFAULT '',
  employer TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'pending', 'retired')),
  decided_at TEXT NOT NULL DEFAULT '',
  evidence_url TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS promotions_signal_idx ON promotions(signal_id);
CREATE INDEX IF NOT EXISTS promotions_board_idx ON promotions(board_id);

-- ---------------------------------------------------------------------------
-- refresh_runs: the ported runKey idempotency store (claim/read/complete).
-- Completion is conditional on status='running' and must be durable.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refresh_runs (
  run_key TEXT PRIMARY KEY,
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL,
  http_status INTEGER,
  response_json TEXT
);

-- ---------------------------------------------------------------------------
-- board_sources: per-board fetch state and provenance. Renamed port of oh-shi
-- `company_sources`; freshness (`last_successful_at` + row `last_verified_at`)
-- advances ONLY on success, failures touch only
-- `last_attempted_at`/`last_error`/`consecutive_failures`.
--
-- EVERY manifest entry is registered here (the coverage surface and
-- prove-or-retire read this table, not the manifest file): `approved` entries
-- with `enabled=1`, `pending`/`retired` entries with `enabled=0` (never
-- fetched, never receipted in `board_runs`). A `board_id` is NULL exactly while
-- the entry carries no committed resolution (a `pending` entry — VAL-MAN-014);
-- NULLs are ignored by `COUNT(DISTINCT board_id)`, so the "distinct DB boards"
-- metric (decision #45) stays the count of COMMITTED boards while every entry
-- remains visible in the registry.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS board_sources (
  id TEXT PRIMARY KEY,
  board_id TEXT,
  provider TEXT NOT NULL DEFAULT '',
  employer TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL DEFAULT '',
  careers_url TEXT NOT NULL DEFAULT '',
  sector TEXT NOT NULL DEFAULT 'Other',
  review_status TEXT NOT NULL DEFAULT 'approved' CHECK (
    review_status IN ('approved', 'pending', 'retired')
  ),
  enabled INTEGER NOT NULL DEFAULT 1,
  discovery_status TEXT NOT NULL DEFAULT 'active',
  first_discovered_at TEXT NOT NULL DEFAULT '',
  last_attempted_at TEXT,
  last_successful_at TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  review_notes TEXT NOT NULL DEFAULT '',
  quarantine_snapshot_id TEXT,
  quarantine_application_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS board_sources_identity_idx
  ON board_sources(provider, board_id);
CREATE INDEX IF NOT EXISTS board_sources_review_idx ON board_sources(review_status);

-- ---------------------------------------------------------------------------
-- ingestion_runs: one row per cycle (run-level receipt).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ingestion_runs (
  run_key TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL,
  metrics_json TEXT NOT NULL DEFAULT '{}'
);

-- ---------------------------------------------------------------------------
-- board_runs: per-cycle per-board receipts (requests/bytes counters + observed
-- and missing counts). Skipped boards (pending/retired manifest entries) get NO
-- row here; they are listed in the run receipt as skipped/not_approved.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS board_runs (
  run_key TEXT NOT NULL,
  board_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('ok', 'failed', 'partial', 'skipped', 'quarantined')
  ),
  requests INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  observed_open_count INTEGER NOT NULL DEFAULT 0,
  missing_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  completed_at TEXT,
  PRIMARY KEY (run_key, board_id)
);

-- ---------------------------------------------------------------------------
-- fragile_job_misses: structured-source closure bookkeeping (a missing identity
-- closes only after two clean snapshots 24–48h apart).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fragile_job_misses (
  job_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  first_miss_at TEXT NOT NULL,
  last_miss_at TEXT NOT NULL,
  clean_miss_count INTEGER NOT NULL CHECK (clean_miss_count >= 1),
  last_run_id TEXT NOT NULL,
  PRIMARY KEY (job_id, source_id)
);

CREATE INDEX IF NOT EXISTS fragile_job_misses_source_idx
  ON fragile_job_misses(source_id, first_miss_at);

-- ---------------------------------------------------------------------------
-- canonical_source_snapshots / canonical_snapshot_members /
-- canonical_snapshot_applications: durable quarantine receipts (ported names and
-- columns). Receipts are never deleted or rewritten; the success path only
-- clears the `board_sources` quarantine pointers.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS canonical_source_snapshots (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'quarantined')),
  existing_open_count INTEGER NOT NULL,
  observed_open_count INTEGER NOT NULL,
  missing_count INTEGER NOT NULL,
  missing_ratio_bps INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  quarantine_reason TEXT,
  board_id TEXT,
  UNIQUE (run_id, source_id)
);

CREATE INDEX IF NOT EXISTS canonical_source_snapshots_source_idx
  ON canonical_source_snapshots(source_id, captured_at);
CREATE INDEX IF NOT EXISTS canonical_source_snapshots_status_idx
  ON canonical_source_snapshots(status);

CREATE TABLE IF NOT EXISTS canonical_snapshot_members (
  snapshot_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('observed', 'missing', 'existing')),
  PRIMARY KEY (snapshot_id, external_id, kind)
);

CREATE TABLE IF NOT EXISTS canonical_snapshot_applications (
  idempotency_key TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL UNIQUE,
  source_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  board_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('running', 'applied', 'rejected', 'failed', 'uncertain')
  ),
  reason TEXT NOT NULL,
  original_fingerprint TEXT NOT NULL,
  fresh_fingerprint TEXT,
  original_existing_count INTEGER NOT NULL,
  fresh_existing_count INTEGER,
  original_observed_count INTEGER NOT NULL,
  fresh_observed_count INTEGER,
  original_missing_count INTEGER NOT NULL,
  fresh_missing_count INTEGER,
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  opened_count INTEGER NOT NULL DEFAULT 0,
  closed_count INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE INDEX IF NOT EXISTS canonical_snapshot_applications_source_idx
  ON canonical_snapshot_applications(source_id, requested_at);
