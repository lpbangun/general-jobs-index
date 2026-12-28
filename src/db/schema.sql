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

-- ---------------------------------------------------------------------------
-- Autonomous discovery: durable request, policy, candidate and evidence ledger.
-- Runtime state is deliberately separate from manifest permission authority.
-- API callers can create requests only; they cannot write receipts/admissions.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS discovery_source_receipts (
  source_id TEXT PRIMARY KEY,
  receipt_json TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL,
  access_mode TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discovery_operations (
  operation_id TEXT PRIMARY KEY,
  client_hash TEXT NOT NULL,
  idempotency_hash TEXT,
  request_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'queued', 'running', 'completed', 'refused', 'failed', 'stopped', 'expired'
  )),
  stage TEXT NOT NULL DEFAULT 'accepted',
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT NOT NULL DEFAULT '{}',
  refusals_json TEXT NOT NULL DEFAULT '[]',
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  lease_token TEXT,
  stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0, 1)),
  request_count INTEGER NOT NULL DEFAULT 0,
  bytes_count INTEGER NOT NULL DEFAULT 0,
  runtime_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS discovery_operations_idempotency_idx
  ON discovery_operations(client_hash, idempotency_hash)
  WHERE idempotency_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS discovery_operations_queue_idx
  ON discovery_operations(state, created_at, operation_id);
CREATE INDEX IF NOT EXISTS discovery_operations_client_window_idx
  ON discovery_operations(client_hash, created_at);
CREATE INDEX IF NOT EXISTS discovery_operations_global_window_idx
  ON discovery_operations(created_at);

CREATE TABLE IF NOT EXISTS discovery_http_request_attempts (
  attempt_id TEXT PRIMARY KEY,
  client_hash TEXT NOT NULL,
  attempted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS discovery_http_request_attempts_window_idx
  ON discovery_http_request_attempts(attempted_at, client_hash);

CREATE TABLE IF NOT EXISTS discovery_candidates (
  candidate_id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  evidence_url TEXT NOT NULL,
  employer TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  sector TEXT NOT NULL DEFAULT '',
  provider TEXT,
  board_id TEXT,
  careers_url TEXT,
  resolution_state TEXT NOT NULL CHECK (resolution_state IN (
    'unresolved', 'ambiguous', 'resolved'
  )),
  verification_state TEXT NOT NULL CHECK (verification_state IN (
    'not_checked', 'verified', 'failed', 'not_applicable'
  )),
  admission_state TEXT NOT NULL CHECK (admission_state IN (
    'not_eligible', 'awaiting_receipt', 'policy_disabled', 'admitted', 'retired', 'refused'
  )),
  verification_attempts INTEGER NOT NULL DEFAULT 0 CHECK (verification_attempts >= 0),
  verification_retry_at TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (source_id, evidence_url, domain)
);
CREATE INDEX IF NOT EXISTS discovery_candidates_admission_idx
  ON discovery_candidates(admission_state, resolution_state, verification_retry_at, last_seen_at);

CREATE TABLE IF NOT EXISTS discovery_admission_denials (
  provider TEXT NOT NULL,
  board_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  denied_at TEXT NOT NULL,
  policy_sha256 TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (provider, board_id, source_id)
);

CREATE TABLE IF NOT EXISTS discovery_host_cooldowns (
  hostname TEXT PRIMARY KEY,
  cooldown_until TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  policy_sha256 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discovery_board_receipts (
  provider TEXT NOT NULL,
  board_id TEXT NOT NULL,
  employer TEXT NOT NULL,
  domain TEXT NOT NULL,
  careers_url TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL CHECK (length(receipt_sha256)=64),
  receipt_origin TEXT NOT NULL CHECK (receipt_origin IN ('manifest', 'discovery_review', 'admission_policy')),
  policy_sha256 TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  review_status TEXT NOT NULL CHECK (review_status IN ('approved', 'retired')),
  PRIMARY KEY (provider, board_id)
);
CREATE INDEX IF NOT EXISTS discovery_board_receipts_domain_idx
  ON discovery_board_receipts(lower(domain), review_status);

CREATE TABLE IF NOT EXISTS discovery_policy_grants (
  policy_sha256 TEXT PRIMARY KEY CHECK (length(policy_sha256)=64),
  policy_version TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS discovery_admissions (
  provider TEXT NOT NULL,
  board_id TEXT NOT NULL,
  employer_domain TEXT NOT NULL,
  cohort TEXT NOT NULL CHECK (cohort IN ('launch', 'net_new')),
  source_id TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  admitted_at TEXT NOT NULL,
  PRIMARY KEY (provider, board_id)
);

CREATE TABLE IF NOT EXISTS employer_size_evidence (
  evidence_id TEXT PRIMARY KEY,
  employer_domain TEXT NOT NULL,
  evidence_url TEXT NOT NULL,
  source_id TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  headcount_min INTEGER,
  headcount_max INTEGER,
  source_text TEXT NOT NULL DEFAULT '',
  receipt_sha256 TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  CHECK (headcount_min IS NULL OR headcount_min >= 0),
  CHECK (headcount_max IS NULL OR headcount_max >= 0),
  CHECK (headcount_min IS NULL OR headcount_max IS NULL OR headcount_min <= headcount_max)
);
CREATE INDEX IF NOT EXISTS employer_size_evidence_domain_idx
  ON employer_size_evidence(employer_domain, observed_at DESC);

CREATE TABLE IF NOT EXISTS discovery_cycles (
  cycle_key TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN (
    'running', 'completed', 'partial', 'refused', 'failed', 'stopped'
  )),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  request_count INTEGER NOT NULL DEFAULT 0,
  bytes_count INTEGER NOT NULL DEFAULT 0,
  runtime_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE IF NOT EXISTS discovery_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  automation_enabled INTEGER NOT NULL DEFAULT 0 CHECK (automation_enabled IN (0, 1)),
  admission_enabled INTEGER NOT NULL DEFAULT 0 CHECK (admission_enabled IN (0, 1)),
  admission_policy_sha256 TEXT NOT NULL DEFAULT '',
  admission_candidate_cursor TEXT NOT NULL DEFAULT '',
  stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
  max_requests INTEGER NOT NULL DEFAULT 2000,
  max_bytes INTEGER NOT NULL DEFAULT 250000000,
  max_runtime_ms INTEGER NOT NULL DEFAULT 3000000,
  max_candidates INTEGER NOT NULL DEFAULT 100,
  max_retained_operations INTEGER NOT NULL DEFAULT 10000,
  max_retained_candidates INTEGER NOT NULL DEFAULT 100000,
  max_retained_signals INTEGER NOT NULL DEFAULT 100000,
  max_retained_cycles INTEGER NOT NULL DEFAULT 10000,
  max_retained_size_evidence INTEGER NOT NULL DEFAULT 10000,
  updated_at TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO discovery_control (id, automation_enabled, admission_enabled, stopped)
VALUES (1, 0, 0, 0);

CREATE TABLE IF NOT EXISTS discovery_scheduler_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cycle_key TEXT,
  owner TEXT,
  lease_until TEXT
);
INSERT OR IGNORE INTO discovery_scheduler_lock (id, cycle_key, owner, lease_until)
VALUES (1, NULL, NULL, NULL);

CREATE TABLE IF NOT EXISTS discovery_pilot_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  activation_sha256 TEXT NOT NULL DEFAULT '' CHECK (activation_sha256='' OR length(activation_sha256)=64),
  owner TEXT,
  lease_until TEXT,
  started_at TEXT,
  deadline_at TEXT,
  next_ordinal INTEGER NOT NULL DEFAULT 1 CHECK (next_ordinal >= 1)
);
INSERT OR IGNORE INTO discovery_pilot_lock
  (id, activation_sha256, owner, lease_until, started_at, deadline_at, next_ordinal)
VALUES (1, '', NULL, NULL, NULL, NULL, 1);

-- Durable cumulative and in-flight reservations for one exact activation envelope.
-- A reservation survives worker/process restarts; it is never reset by retrying a pilot.
CREATE TABLE IF NOT EXISTS discovery_pilot_budget (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  activation_sha256 TEXT NOT NULL CHECK (length(activation_sha256)=64),
  envelope_sha256 TEXT NOT NULL CHECK (length(envelope_sha256)=64),
  policy_sha256 TEXT NOT NULL CHECK (length(policy_sha256)=64),
  source_receipts_sha256 TEXT NOT NULL CHECK (length(source_receipts_sha256)=64),
  max_total_requests INTEGER NOT NULL CHECK (max_total_requests >= 1),
  max_total_bytes INTEGER NOT NULL CHECK (max_total_bytes >= 1),
  max_total_runtime_ms INTEGER NOT NULL CHECK (max_total_runtime_ms >= 1000),
  max_total_candidates INTEGER NOT NULL CHECK (max_total_candidates >= 1),
  max_total_admissions INTEGER NOT NULL CHECK (max_total_admissions >= 1),
  max_total_operations INTEGER NOT NULL CHECK (max_total_operations >= 0),
  max_remote_db_calls INTEGER NOT NULL CHECK (max_remote_db_calls >= 1),
  max_remote_db_command_bytes INTEGER NOT NULL CHECK (max_remote_db_command_bytes >= 1),
  max_remote_db_result_bytes INTEGER NOT NULL CHECK (max_remote_db_result_bytes >= 1),
  max_client_requests_per_minute INTEGER NOT NULL CHECK (max_client_requests_per_minute BETWEEN 1 AND 5),
  max_global_requests_per_minute INTEGER NOT NULL CHECK (max_global_requests_per_minute BETWEEN 1 AND 50),
  max_concurrent_pilots INTEGER NOT NULL CHECK (max_concurrent_pilots = 1),
  max_concurrent_operations INTEGER NOT NULL CHECK (max_concurrent_operations = 1),
  max_concurrent_requests_per_host INTEGER NOT NULL CHECK (max_concurrent_requests_per_host = 1),
  max_host_requests_per_second REAL NOT NULL CHECK (max_host_requests_per_second > 0 AND max_host_requests_per_second <= 1),
  max_storage_bytes INTEGER NOT NULL CHECK (max_storage_bytes >= 1),
  max_retained_candidates INTEGER NOT NULL CHECK (max_retained_candidates >= 1),
  max_retained_admissions INTEGER NOT NULL CHECK (max_retained_admissions >= 1),
  max_retained_denials INTEGER NOT NULL CHECK (max_retained_denials >= 1),
  max_retained_operations INTEGER NOT NULL CHECK (max_retained_operations >= 1),
  max_retained_cycles INTEGER NOT NULL CHECK (max_retained_cycles >= 1),
  max_retained_signals INTEGER NOT NULL CHECK (max_retained_signals >= 1),
  max_retained_size_evidence INTEGER NOT NULL CHECK (max_retained_size_evidence >= 1),
  used_requests INTEGER NOT NULL DEFAULT 0 CHECK (used_requests >= 0),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  used_runtime_ms INTEGER NOT NULL DEFAULT 0 CHECK (used_runtime_ms >= 0),
  used_candidates INTEGER NOT NULL DEFAULT 0 CHECK (used_candidates >= 0),
  used_admissions INTEGER NOT NULL DEFAULT 0 CHECK (used_admissions >= 0),
  used_operations INTEGER NOT NULL DEFAULT 0 CHECK (used_operations >= 0),
  used_remote_db_calls INTEGER NOT NULL DEFAULT 0 CHECK (used_remote_db_calls >= 0),
  used_remote_db_command_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_remote_db_command_bytes >= 0),
  used_remote_db_result_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_remote_db_result_bytes >= 0),
  ordinary_result_exhausted INTEGER NOT NULL DEFAULT 0 CHECK (ordinary_result_exhausted IN (0,1)),
  emergency_reserve_booked INTEGER NOT NULL DEFAULT 0 CHECK (emergency_reserve_booked IN (0,1)),
  emergency_used_statements INTEGER NOT NULL DEFAULT 0 CHECK (emergency_used_statements BETWEEN 0 AND 16),
  emergency_used_calls INTEGER NOT NULL DEFAULT 0 CHECK (emergency_used_calls BETWEEN 0 AND 48),
  emergency_used_command_bytes INTEGER NOT NULL DEFAULT 0 CHECK (emergency_used_command_bytes BETWEEN 0 AND 64000),
  emergency_used_result_bytes INTEGER NOT NULL DEFAULT 0 CHECK (emergency_used_result_bytes BETWEEN 0 AND 64000),
  emergency_used_runtime_ms INTEGER NOT NULL DEFAULT 0 CHECK (emergency_used_runtime_ms BETWEEN 0 AND 360000),
  reserved_requests INTEGER NOT NULL DEFAULT 0 CHECK (reserved_requests >= 0),
  reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  reserved_runtime_ms INTEGER NOT NULL DEFAULT 0 CHECK (reserved_runtime_ms >= 0),
  reserved_candidates INTEGER NOT NULL DEFAULT 0 CHECK (reserved_candidates >= 0),
  reserved_admissions INTEGER NOT NULL DEFAULT 0 CHECK (reserved_admissions >= 0),
  reserved_operations INTEGER NOT NULL DEFAULT 0 CHECK (reserved_operations >= 0),
  current_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (current_ordinal >= 0),
  window_active INTEGER NOT NULL DEFAULT 0 CHECK (window_active IN (0, 1)),
  window_deadline_at TEXT,
  operation_state INTEGER NOT NULL DEFAULT 0 CHECK (operation_state IN (0, 1, 2)),
  operation_requests INTEGER NOT NULL DEFAULT 0 CHECK (operation_requests >= 0),
  operation_bytes INTEGER NOT NULL DEFAULT 0 CHECK (operation_bytes >= 0),
  operation_runtime_ms INTEGER NOT NULL DEFAULT 0 CHECK (operation_runtime_ms >= 0),
  operation_candidates INTEGER NOT NULL DEFAULT 0 CHECK (operation_candidates >= 0),
  operation_admissions INTEGER NOT NULL DEFAULT 0 CHECK (operation_admissions >= 0),
  operation_count INTEGER NOT NULL DEFAULT 0 CHECK (operation_count >= 0),
  logical_storage_bytes INTEGER NOT NULL DEFAULT 0 CHECK (logical_storage_bytes >= 0),
  updated_at TEXT NOT NULL
);

-- Frozen round-zero baseline: all 127 registry employers (39 approved + 88 pending),
-- not merely the launch boards. Net-new attribution excludes this complete set.
CREATE TABLE IF NOT EXISTS discovery_launch_registry (
  manifest_index INTEGER PRIMARY KEY,
  employer_key TEXT NOT NULL,
  domain_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS discovery_launch_registry_domain_idx ON discovery_launch_registry(domain_key);
CREATE INDEX IF NOT EXISTS discovery_launch_registry_employer_idx ON discovery_launch_registry(employer_key);
INSERT OR IGNORE INTO discovery_launch_registry (manifest_index, employer_key, domain_key) VALUES
  (1, 'artificial intelligence underwriting company', 'aiuc-1.com'),
  (2, 'amplify renewables', 'amplifyrenewables.com'),
  (3, 'apex space', 'apexspace.com'),
  (4, 'vistulo', 'ats.vistulo.com'),
  (5, 'balerion ai', 'balerion.ai'),
  (6, 'biobase', 'biobase.ai'),
  (7, 'boom supersonic', 'boomsupersonic.com'),
  (8, 'brilliant org', 'brilliant.org'),
  (9, 'cardog', 'cardog.app'),
  (10, 'operations1', 'career.operations1.com'),
  (11, 'confido legal', 'careers.confidolegal.com'),
  (12, 'dat', 'careers.dat.com'),
  (13, 'catalyst wayfare ai', 'catalystwayfare.ai'),
  (14, 'child mind institute', 'childmind.org'),
  (15, 'constructor', 'constructor.io'),
  (16, 'covar', 'covar.com'),
  (17, 'exe dev', 'crawshaw.io'),
  (18, 'deya', 'deya.health'),
  (19, 'enrollment123', 'e123insurtech.com'),
  (20, 'figma', 'eeoc.gov'),
  (21, 'harmonic', 'egmn.fa.us2.oraclecloud.com'),
  (22, 'devin https experiencedevin com', 'experiencedevin.com'),
  (23, 'factory', 'factory.ai'),
  (24, 'fanaticscollectibles', 'fanaticsinc.com'),
  (25, 'flixtrain', 'flix.careers'),
  (26, 'freeform http freeform co', 'freeform.co'),
  (27, 'furtim modus', 'furtimmodus.com'),
  (28, 'starlight', 'get-starlight.notion.site'),
  (29, 'odk', 'getodk.org'),
  (30, 'areo', 'goareo.com'),
  (31, 'g research', 'gresearch.com'),
  (32, 'infohawk', 'infohawk.com'),
  (33, 'jawa gg', 'jawagg.notion.site'),
  (34, 'jobgether', 'jobgether.com'),
  (35, 'aimi', 'join.com'),
  (36, 'liqid lam', 'lgt.com'),
  (37, 'lilt production', 'lilt.com'),
  (38, 'deepl', 'deepl.com'),
  (39, 'flow traders', 'lnkd.in'),
  (40, 'lumen labs', 'lumenresearch.co'),
  (41, 'matterhaul', 'matterhaul.com'),
  (42, 'mattermost', 'mattermost.com'),
  (43, 'miltenyi biotec', 'miltenyibiotec.com'),
  (44, 'mingla', 'mingla.com'),
  (45, 'monumental', 'monumental.co'),
  (46, 'monumint yc w24', 'monumint.com'),
  (47, 'motan', 'motan-group.com'),
  (48, 'muris', 'muris.ai'),
  (49, 'natera', 'natera.com'),
  (50, 'neon commerce', 'neonpay.com'),
  (51, 'newton s tree', 'newtonstree.ai'),
  (52, 'obi9', 'obi9.ai'),
  (53, 'ohr', 'ohr.xyz'),
  (54, 'open education applications neon', 'openeducation.foundation'),
  (55, 'pagelove', 'pagelove.com'),
  (56, 'pathos ai', 'pathos.com'),
  (57, 'pleo', 'pleo.io'),
  (58, 'paul scherrer institut psi switzerland', 'psi.ch'),
  (59, 'quill', 'quill.co'),
  (60, 'relativity space', 'relativityspace.com'),
  (61, 'relevant healthcare', 'relevant.healthcare'),
  (62, 'rerun', 'rerun.io'),
  (63, 'rinse', 'rinse.com'),
  (64, 'seeq', 'seeq.com'),
  (65, 'shepherd series b', 'shepherdinsurance.com'),
  (66, 'silkline', 'silkline.ai'),
  (67, 'smarkets https www smarkets com', 'smarkets.com'),
  (68, 'snout https snout com', 'snout.com'),
  (69, 'solveintelligence', 'solveintelligence.com'),
  (70, 'sonyinteractiveentertainmentglobal', 'sonyinteractive.com'),
  (71, 'spade', 'spade.com'),
  (72, 'springcraft', 'springcraft.ai'),
  (73, 'stand', 'standinsurance.com'),
  (74, 'st jude children s research hospital', 'stjude.org'),
  (75, 'strobe power', 'strobepower.com'),
  (76, 'pascal', 'teampascal.com'),
  (77, 'qonto', 'trustpilot.com'),
  (78, 'cologne germany', 'umh.app'),
  (79, 'uncountable', 'uncountable.com'),
  (80, 'valstad shipworks', 'valstad.com'),
  (81, 'vcluster labs', 'vcluster.com'),
  (82, 'whistle robotics', 'whistlerobotics.com'),
  (83, 'anterior', 'anterior.com'),
  (84, 'carwow', 'youtube.com'),
  (85, 'artificial analysis', ''),
  (86, 'attendi', ''),
  (87, 'comity inc', ''),
  (88, 'deeter analytics', ''),
  (89, 'latchbio', 'latch.bio'),
  (90, 'middesk', 'middesk.com'),
  (91, 'odyssey', ''),
  (92, 'oscilar', 'oscilar.com'),
  (93, 'reframe systems', 'reframesystems.com'),
  (94, 'robotics and ai institute', ''),
  (95, 'turquoise health', 'turquoise.health'),
  (96, 'wikimedia foundation', ''),
  (97, 'oklo', 'oklo.com'),
  (98, 'care access', 'careaccess.com'),
  (99, 'maven clinic', 'mavenclinic.com'),
  (100, 'coursera', 'coursera.org'),
  (101, 'duolingo', 'duolingo.com'),
  (102, 'flexport', 'flexport.com'),
  (103, 'cargomatic', 'cargomatic.com'),
  (104, 'bombas', 'bombas.com'),
  (105, 'convene hospitality group', 'convene.com'),
  (106, 'sentilink', 'sentilink.com'),
  (107, 'berkshire hathaway homestate companies', 'bhhc.com'),
  (108, 'findigs', 'findigs.com'),
  (109, 'ro', 'ro.co'),
  (110, 'the menta education group', 'menta.com'),
  (111, 'insomnia cookies', 'insomniacookies.com'),
  (112, 'csc generation', 'cscgeneration.com'),
  (113, 'fi', 'tryfi.com'),
  (114, 'arrive logistics', 'arrivelogistics.com'),
  (115, 'fvi school of nursing and technology', 'fvi.edu'),
  (116, 'indian creek school', 'indiancreekschool.org'),
  (117, 'phoenix home care and hospice', 'phoenixhomehc.com'),
  (118, 'alexander dennis', 'alexander-dennis.com'),
  (119, 'carewell', 'carewell.com'),
  (120, 'thomas creek woodworks', 'thomascreekww.com'),
  (121, 'experian', 'experian.com'),
  (122, 'lakeshore learning materials llc', 'lakeshorelearning.com'),
  (123, 'national vision', 'nationalvision.com'),
  (124, 'motel one', 'motel-one.com'),
  (125, 'best logistics group', 'bestlogisticsgroup.com'),
  (126, 'odyssey hotel group', 'odysseyhotelgroup.com'),
  (127, 'the hospitality recruiters', 'thehospitalityrecruiters.com');

CREATE TABLE IF NOT EXISTS discovery_launch_registry_metadata (
  manifest_index INTEGER PRIMARY KEY REFERENCES discovery_launch_registry(manifest_index),
  review_status TEXT NOT NULL CHECK (review_status IN ('approved','pending')),
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256)=64),
  employer_key TEXT NOT NULL,
  domain_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS discovery_launch_registry_metadata_status_idx
  ON discovery_launch_registry_metadata(review_status);
WITH launch_status(manifest_index,review_status) AS (VALUES
  (1, 'approved'),
  (2, 'pending'),
  (3, 'pending'),
  (4, 'pending'),
  (5, 'pending'),
  (6, 'pending'),
  (7, 'pending'),
  (8, 'pending'),
  (9, 'pending'),
  (10, 'pending'),
  (11, 'pending'),
  (12, 'pending'),
  (13, 'pending'),
  (14, 'pending'),
  (15, 'pending'),
  (16, 'pending'),
  (17, 'pending'),
  (18, 'pending'),
  (19, 'pending'),
  (20, 'pending'),
  (21, 'pending'),
  (22, 'pending'),
  (23, 'pending'),
  (24, 'pending'),
  (25, 'pending'),
  (26, 'pending'),
  (27, 'pending'),
  (28, 'pending'),
  (29, 'pending'),
  (30, 'pending'),
  (31, 'pending'),
  (32, 'pending'),
  (33, 'pending'),
  (34, 'pending'),
  (35, 'pending'),
  (36, 'pending'),
  (37, 'pending'),
  (38, 'pending'),
  (39, 'pending'),
  (40, 'pending'),
  (41, 'pending'),
  (42, 'pending'),
  (43, 'pending'),
  (44, 'pending'),
  (45, 'pending'),
  (46, 'pending'),
  (47, 'pending'),
  (48, 'pending'),
  (49, 'pending'),
  (50, 'pending'),
  (51, 'pending'),
  (52, 'pending'),
  (53, 'pending'),
  (54, 'pending'),
  (55, 'pending'),
  (56, 'pending'),
  (57, 'pending'),
  (58, 'pending'),
  (59, 'pending'),
  (60, 'approved'),
  (61, 'pending'),
  (62, 'pending'),
  (63, 'pending'),
  (64, 'pending'),
  (65, 'pending'),
  (66, 'pending'),
  (67, 'pending'),
  (68, 'pending'),
  (69, 'pending'),
  (70, 'pending'),
  (71, 'pending'),
  (72, 'pending'),
  (73, 'pending'),
  (74, 'pending'),
  (75, 'pending'),
  (76, 'pending'),
  (77, 'pending'),
  (78, 'pending'),
  (79, 'pending'),
  (80, 'pending'),
  (81, 'pending'),
  (82, 'pending'),
  (83, 'approved'),
  (84, 'pending'),
  (85, 'pending'),
  (86, 'pending'),
  (87, 'pending'),
  (88, 'pending'),
  (89, 'approved'),
  (90, 'approved'),
  (91, 'pending'),
  (92, 'approved'),
  (93, 'approved'),
  (94, 'pending'),
  (95, 'approved'),
  (96, 'pending'),
  (97, 'approved'),
  (98, 'approved'),
  (99, 'approved'),
  (100, 'approved'),
  (101, 'approved'),
  (102, 'approved'),
  (103, 'approved'),
  (104, 'approved'),
  (105, 'approved'),
  (106, 'approved'),
  (107, 'approved'),
  (108, 'approved'),
  (109, 'approved'),
  (110, 'approved'),
  (111, 'approved'),
  (112, 'approved'),
  (113, 'approved'),
  (114, 'approved'),
  (115, 'approved'),
  (116, 'approved'),
  (117, 'approved'),
  (118, 'approved'),
  (119, 'approved'),
  (120, 'approved'),
  (121, 'approved'),
  (122, 'approved'),
  (123, 'approved'),
  (124, 'approved'),
  (125, 'approved'),
  (126, 'approved'),
  (127, 'approved')
)
INSERT OR IGNORE INTO discovery_launch_registry_metadata
  (manifest_index,review_status,manifest_sha256,employer_key,domain_key)
SELECT launch.manifest_index, launch_status.review_status,
  'd06f3e422ce8d3315406bff08cc64973413582c56969ec29dce8ec77170852e7',
  launch.employer_key, launch.domain_key
FROM discovery_launch_registry AS launch
JOIN launch_status USING (manifest_index);
