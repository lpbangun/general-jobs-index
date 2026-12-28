// Table/column vocabulary for the canonical DDL in `src/db/schema.sql`.
//
// This module is import-safe for the Worker bundle: it has NO Node imports and
// no side effects. The DDL itself is loaded and applied by `schema-loader.ts`
// (Node-side only — the Worker never applies schema).
//
// `schema.sql` is the single source of truth: nothing here restates DDL.

/** Every table (and virtual table) the canonical schema creates. */
export const SCHEMA_TABLES = [
  "jobs",
  "jobs_fts",
  "job_observations",
  "changes",
  "signals",
  "promotions",
  "refresh_runs",
  "board_sources",
  "ingestion_runs",
  "board_runs",
  "fragile_job_misses",
  "canonical_source_snapshots",
  "canonical_snapshot_members",
  "canonical_snapshot_applications",
  "discovery_source_receipts",
  "discovery_operations",
  "discovery_http_request_attempts",
  "discovery_candidates",
  "discovery_board_receipts",
  "discovery_policy_grants",
  "discovery_admission_denials",
  "discovery_host_cooldowns",
  "discovery_admissions",
  "employer_size_evidence",
  "discovery_cycles",
  "discovery_control",
  "discovery_scheduler_lock",
  "discovery_pilot_lock",
  "discovery_pilot_budget",
  "discovery_launch_registry",
  "discovery_launch_registry_metadata",
] as const;

export const FTS_TABLE = "jobs_fts";
export const FTS_TOKENIZER = "porter unicode61";
/** Columns of `jobs_fts`, in index order. */
export const FTS_COLUMNS = ["title", "summary", "location"] as const;

export const JOB_STATUSES = ["open", "closed"] as const;
export const GEOGRAPHY_STATUSES = [
  "us_location",
  "remote_us",
  "remote_unspecified_global",
] as const;
export const BOARD_RUN_STATUSES = ["ok", "failed", "partial", "skipped", "quarantined"] as const;
export const CHANGE_TYPES = ["job_opened", "job_closed", "job_updated"] as const;
export const MATCH_METHODS = [
  "new",
  "stable_id",
  "canonical_url",
  "high_confidence",
  "backfill",
] as const;
export const SIGNAL_SOURCE_KINDS = [
  "lca_filing",
  "sector_directory",
  "open_dataset",
  "cleared_index",
  "manual",
] as const;
export const BOARD_REVIEW_STATUSES = ["approved", "pending", "retired"] as const;

/** Table names used by the persistence layer and the API. */
export const TABLES = {
  jobs: "jobs",
  jobObservations: "job_observations",
  changes: "changes",
  signals: "signals",
  promotions: "promotions",
  refreshRuns: "refresh_runs",
  boardSources: "board_sources",
  ingestionRuns: "ingestion_runs",
  boardRuns: "board_runs",
  fragileJobMisses: "fragile_job_misses",
  canonicalSourceSnapshots: "canonical_source_snapshots",
  canonicalSnapshotMembers: "canonical_snapshot_members",
  canonicalSnapshotApplications: "canonical_snapshot_applications",
  discoverySourceReceipts: "discovery_source_receipts",
  discoveryOperations: "discovery_operations",
  discoveryCandidates: "discovery_candidates",
  discoveryAdmissions: "discovery_admissions",
  employerSizeEvidence: "employer_size_evidence",
  discoveryCycles: "discovery_cycles",
  discoveryControl: "discovery_control",
  discoverySchedulerLock: "discovery_scheduler_lock",
  discoveryPilotLock: "discovery_pilot_lock",
  discoveryPilotBudget: "discovery_pilot_budget",
  discoveryLaunchRegistry: "discovery_launch_registry",
  discoveryLaunchRegistryMetadata: "discovery_launch_registry_metadata",
} as const;
