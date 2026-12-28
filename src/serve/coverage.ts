// Coverage surface: `GET /api/v1/coverage` (architecture.md §8/§10, decision
// #16). Every number here is a plain aggregate over the index the read API
// already serves from — no manifest file is read at request time (the Worker has
// no filesystem; the `board_sources` registry IS the manifest mirror the ingest
// runner maintains, decision #45).
//
// The metrics name their own scope:
//
//   * `distinct_boards` — `COUNT(DISTINCT board_id) FROM board_sources`, the
//     "distinct DB boards" definition (decisions #16/#45). A `jobs` count is
//     NOT this metric.
//   * `boards_by_review_status` — the registry grouped by `review_status`
//     (approved/pending/retired, all three keys always present so an honest 0
//     is reported rather than a missing bucket).
//   * `jobs_by_sector` / `jobs_by_provider` — JOBS grouped over ALL rows
//     (open and closed), which is exactly what `/api/v1/search?status=all`
//     totals per facet.
//   * `prove_or_retire` — one explicit state per recruitee/smartrecruiters
//     registry entry: `retired` (the review verdict), `proven` (a complete
//     verified snapshot has been applied — `last_successful_at` is written only
//     by a successful, non-quarantined refresh) or `pending` (no verdict and no
//     verified snapshot yet). An entry is never silently absent.
//   * `geography_label` — the honest dataset label (decision #15).
//   * `deployed_sha` — the immutable Git base commit identity.
//   * `deployed_content_sha256` and `deployed_bundle_sha256` — the exact
//     uncommitted source/config tree and normalized deployed bundle identities.
//     Missing or malformed defines report null; these values are never guessed.
import type { D1Driver } from "../db/d1-driver";
import { assertLaunchRegistryIntegrity, type LaunchRegistryIntegrity } from "../discovery/launch-registry";
import { deployedSha } from "../lib/refresh-contract";
import { SECTOR_TAXONOMY } from "../lib/types";
import { usEligibility } from "./rows";

/** The honest dataset label (decision #15; served here and in `/llms.txt`). */
export const GEOGRAPHY_LABEL = "US-eligible postings, including global/unspecified remote";
export const VERIFIED_OPEN_FRESHNESS_WINDOW_MS = 2 * 60 * 60 * 1_000;
export const VERIFIED_OPEN_FRESHNESS_WINDOW_HOURS = 2;

export function coverageMeasurementTime(now = Date.now()): string {
  const testClock = (globalThis as unknown as Record<string, unknown>).__GJI_FIXTURE_NOW__;
  const timestamp = typeof testClock === "string" ? Date.parse(testClock) : now;
  return new Date(Math.floor(timestamp / 60_000) * 60_000).toISOString();
}

export const FRESH_VERIFIED_OPEN_CONDITION = `jobs.status='open' AND board_sources.enabled=1
  AND board_sources.review_status='approved' AND board_sources.discovery_status='active'
  AND board_sources.last_successful_at IS NOT NULL
  AND (board_sources.last_error IS NULL OR board_sources.last_successful_at>=board_sources.last_attempted_at)
  AND board_sources.last_successful_at>=? AND board_sources.last_successful_at<=?
  AND jobs.last_verified_at>=board_sources.last_successful_at
  AND jobs.last_verified_at>=? AND jobs.last_verified_at<=?`;

export function freshnessParameters(measuredAt: string): [string, string, string, string] {
  const freshnessCutoff = new Date(Date.parse(measuredAt) - VERIFIED_OPEN_FRESHNESS_WINDOW_MS).toISOString();
  return [freshnessCutoff, measuredAt, freshnessCutoff, measuredAt];
}

export async function readCurrentVerifiedOpenJobIds(
  db: D1Driver,
  jobIds: readonly string[],
  measuredAt: string,
): Promise<Set<string>> {
  if (!jobIds.length) return new Set();
  const rows = await db.query<{ id: string }>(
    `SELECT jobs.id FROM jobs JOIN board_sources
       ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE jobs.id IN (${jobIds.map(() => "?").join(", ")})
       AND ${FRESH_VERIFIED_OPEN_CONDITION}`,
    [...jobIds, ...freshnessParameters(measuredAt)],
  );
  return new Set(rows.map((row) => row.id));
}

/** Providers whose cycle-2 verdict is reported by `prove_or_retire` (decision #38). */
export const PROVE_OR_RETIRE_PROVIDERS = ["recruitee", "smartrecruiters"] as const;

export type ProveOrRetireState = "proven" | "retired" | "pending";

export type ProveOrRetireEntry = {
  board_id: string;
  provider: string;
  state: ProveOrRetireState;
};

export type EmployerSizeEvidenceReference = {
  evidence_id: string;
  employer_domain: string;
  source_id: string;
  evidence_url: string;
  evidence_kind: string;
  headcount_min: number | null;
  headcount_max: number | null;
  observed_at: string;
  receipt_sha256: string;
};

export type CoveragePayload = {
  measured_at: string;
  index_watermark: string;
  freshness_window_hours: number;
  automation: { enabled: boolean; admission_enabled: boolean; stopped: boolean };
  distinct_boards: number;
  boards_by_review_status: { approved: number; pending: number; retired: number };
  jobs_by_sector: Record<string, number>;
  jobs_by_provider: Record<string, number>;
  jobs_by_status: { open: number; closed: number };
  prove_or_retire: ProveOrRetireEntry[];
  /** Current open rows measured against each board's latest successful cycle. */
  verified_open: { total: number; fresh: number; stale: number; closed: number };
  /** Row counts, not a rights audit or a cross-board deduped acceptance claim. */
  us_eligibility: {
    basis: "explicit_us_row_geography_v1";
    open_confirmed: number; open_unknown: number;
    fresh_confirmed: number; fresh_unknown: number;
  };
  verified_open_by_sector: Record<string, number>;
  job_sector_taxonomy: readonly string[];
  verified_open_sector_basis: "stable_job_row_sector_taxonomy_v1";
  verified_open_by_provider: Record<string, number>;
  verified_open_by_board: Array<{ board_id: string; provider: string; jobs: number }>;
  launch_registry: LaunchRegistryIntegrity;
  launch_cohort: { verified_open: number; total_rows: number };
  net_new_cohort: { verified_open: number; total_rows: number; employers: number };
  unattributed_cohort: { verified_open: number; total_rows: number; employers: number };
  employer_size: Record<"small" | "large" | "unknown", { jobs: number; employers: number; evidence: EmployerSizeEvidenceReference[] }>;
  concentration: { max_board_share: number; max_provider_share: number; max_sector_share: number };
  geography_label: string;
  pilot_window: {
    active: boolean;
    activation_sha256: string | null;
    policy_sha256: string | null;
    source_receipts_sha256: string | null;
    deadline_at: string | null;
    current_ordinal: number;
    requests: { used: number; reserved: number; max: number };
    bytes: { used: number; reserved: number; max: number };
    runtime_ms: { used: number; reserved: number; max: number };
    candidates: { used: number; reserved: number; max: number };
    admissions: { used: number; reserved: number; max: number };
    operations: { used: number; reserved: number; max: number };
    remote_db: {
      logical_calls: { used: number; max: number };
      command_bytes: { used: number; max: number };
      result_bytes: { used: number; max: number };
    };
    logical_storage_bytes: { used: number; max: number };
    billing_cost_usd: null;
    billing_cost_status: "unknown";
  };
  deployed_sha: string | null;
  deployed_content_sha256: string | null;
  deployed_bundle_sha256: string | null;
};

export type CoverageResult = {
  coverage: CoveragePayload;
  total: number;
  generatedAt: string;
};

/**
 * The deployed build identity, or null when the bundle carries none.
 *
 * `deployedSha()` (ported `refresh-contract.ts`) throws when the define is
 * absent or malformed; a read surface must not fail for a missing build stamp,
 * and inventing one would be dishonest — so the field reports null.
 */
export function readDeployedSha(): string | null {
  try {
    return deployedSha();
  } catch {
    return null;
  }
}

function readDeployedSha256(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) && !/^0{64}$/i.test(value)
    ? value.toLowerCase() : null;
}

export function readDeployedContentSha256(): string | null {
  try { return readDeployedSha256(__DEPLOYED_CONTENT_SHA256__); } catch { return null; }
}

export function readDeployedBundleSha256(): string | null {
  try { return readDeployedSha256(__DEPLOYED_BUNDLE_SHA256__); } catch { return null; }
}

function countsBy(rows: ReadonlyArray<{ key: string; n: number }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.key ?? ""] = Number(row.n ?? 0);
  return counts;
}

/** Derive one entry's prove-or-retire state from its registry row. */
export function proveOrRetireState(row: {
  review_status: string;
  last_successful_at: string | null;
}): ProveOrRetireState {
  if (row.review_status === "retired") return "retired";
  if (row.last_successful_at) return "proven";
  return "pending";
}

/** Run one `/api/v1/coverage` request. */
export async function readCoverage(
  db: D1Driver,
  watermark: string,
  measuredAt = coverageMeasurementTime(),
): Promise<CoverageResult> {
  const freshCondition = FRESH_VERIFIED_OPEN_CONDITION;
  const freshnessParams = freshnessParameters(measuredAt);
  const launchRegistry = await assertLaunchRegistryIntegrity(db);
  const [pilotBudget] = await db.query<{
    activation_sha256: string; policy_sha256: string; source_receipts_sha256: string;
    window_active: number; window_deadline_at: string | null; current_ordinal: number;
    used_requests: number; reserved_requests: number; max_total_requests: number;
    used_bytes: number; reserved_bytes: number; max_total_bytes: number;
    used_runtime_ms: number; reserved_runtime_ms: number; max_total_runtime_ms: number;
    used_candidates: number; reserved_candidates: number; max_total_candidates: number;
    used_admissions: number; reserved_admissions: number; max_total_admissions: number;
    used_operations: number; reserved_operations: number; max_total_operations: number;
    used_remote_db_calls: number; max_remote_db_calls: number;
    used_remote_db_command_bytes: number; max_remote_db_command_bytes: number;
    used_remote_db_result_bytes: number; max_remote_db_result_bytes: number;
    logical_storage_bytes: number; max_storage_bytes: number;
  }>("SELECT * FROM discovery_pilot_budget WHERE id=1");
  const [distinct] = await db.query<{ n: number }>(
    "SELECT COUNT(DISTINCT board_id) AS n FROM board_sources",
  );
  const reviewRows = await db.query<{ review_status: string; n: number }>(
    "SELECT review_status, COUNT(*) AS n FROM board_sources GROUP BY review_status",
  );
  const sectorRows = await db.query<{ key: string; n: number }>(
    "SELECT sector AS key, COUNT(*) AS n FROM jobs GROUP BY sector ORDER BY sector",
  );
  const providerRows = await db.query<{ key: string; n: number }>(
    "SELECT provider AS key, COUNT(*) AS n FROM jobs GROUP BY provider ORDER BY provider",
  );
  const registryRows = await db.query<{ board_id: string; provider: string; review_status: string; last_successful_at: string | null }>(
    `SELECT board_id, provider, review_status, last_successful_at FROM board_sources
      WHERE provider IN (${PROVE_OR_RETIRE_PROVIDERS.map(() => "?").join(", ")})
      ORDER BY board_id`,
    [...PROVE_OR_RETIRE_PROVIDERS],
  );
  const [control] = await db.query<{ automation_enabled: number; admission_enabled: number; stopped: number }>(
    "SELECT automation_enabled, admission_enabled, stopped FROM discovery_control WHERE id=1",
  );
  const [verifiedCounts] = await db.query<{ open_total: number; fresh: number; closed: number }>(
    `SELECT
       SUM(CASE WHEN jobs.status='open' THEN 1 ELSE 0 END) AS open_total,
       SUM(CASE WHEN (${freshCondition}) THEN 1 ELSE 0 END) AS fresh,
       SUM(CASE WHEN jobs.status='closed' THEN 1 ELSE 0 END) AS closed
     FROM jobs LEFT JOIN board_sources
       ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id`,
    freshnessParams,
  );
  const verifiedBySector = await db.query<{ key: string; n: number }>(
    `SELECT jobs.sector AS key, COUNT(*) AS n FROM jobs
       JOIN board_sources ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE ${freshCondition} GROUP BY jobs.sector ORDER BY jobs.sector`, freshnessParams,
  );
  const verifiedByProvider = await db.query<{ key: string; n: number }>(
    `SELECT jobs.provider AS key, COUNT(*) AS n FROM jobs
       JOIN board_sources ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE ${freshCondition} GROUP BY jobs.provider ORDER BY jobs.provider`, freshnessParams,
  );
  const verifiedByBoard = await db.query<{ board_id: string; provider: string; jobs: number }>(
    `SELECT jobs.board_id, jobs.provider, COUNT(*) AS jobs FROM jobs
       JOIN board_sources ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE ${freshCondition}
     GROUP BY jobs.provider, jobs.board_id ORDER BY jobs.board_id`, freshnessParams,
  );
  const eligibilityRows = await db.query<{ geography_status: string; open_rows: number; fresh_rows: number }>(
    `SELECT jobs.geography_status, COUNT(*) AS open_rows,
       SUM(CASE WHEN (${freshCondition}) THEN 1 ELSE 0 END) AS fresh_rows
     FROM jobs LEFT JOIN board_sources
       ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE jobs.status='open' GROUP BY jobs.geography_status`, freshnessParams,
  );
  const eligibility = { basis: "explicit_us_row_geography_v1" as const,
    open_confirmed: 0, open_unknown: 0, fresh_confirmed: 0, fresh_unknown: 0 };
  for (const row of eligibilityRows) {
    const state = usEligibility(row.geography_status);
    eligibility[`open_${state}`] += Number(row.open_rows ?? 0);
    eligibility[`fresh_${state}`] += Number(row.fresh_rows ?? 0);
  }
  const cohortRows = await db.query<{ cohort: string; total_rows: number; verified_open: number; employers: number }>(
    `SELECT CASE
         WHEN EXISTS (SELECT 1 FROM discovery_launch_registry AS launch
           WHERE (launch.domain_key<>'' AND launch.domain_key=lower(COALESCE(board_sources.domain, '')))
             OR launch.employer_key=lower(trim(COALESCE(board_sources.employer, '')))) THEN 'launch'
         WHEN discovery_admissions.cohort='net_new' THEN 'net_new'
         ELSE 'unattributed'
       END AS cohort,
       COUNT(jobs.id) AS total_rows,
       SUM(CASE WHEN (${freshCondition}) THEN 1 ELSE 0 END) AS verified_open,
       COUNT(DISTINCT COALESCE(NULLIF(lower(board_sources.domain), ''), jobs.board_id)) AS employers
     FROM jobs LEFT JOIN board_sources
       ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     LEFT JOIN discovery_admissions
       ON discovery_admissions.provider=jobs.provider AND discovery_admissions.board_id=jobs.board_id
     GROUP BY cohort`, freshnessParams,
  );
  const sizeRows = await db.query<{ bucket: string; jobs: number; employers: number }>(
    `WITH verified_jobs AS (
       SELECT jobs.id, board_sources.domain
       FROM jobs JOIN board_sources
         ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
       WHERE ${freshCondition}
     ), latest_size_evidence AS (
       SELECT evidence.* FROM employer_size_evidence AS evidence
       WHERE observed_at=(SELECT MAX(current.observed_at) FROM employer_size_evidence AS current
         WHERE current.employer_domain=evidence.employer_domain AND current.observed_at<=?)
     ), size_by_domain AS (
       SELECT employer_domain,
         MAX(CASE WHEN headcount_max IS NOT NULL AND headcount_max <= 50 THEN 1 ELSE 0 END) AS small_evidence,
         MAX(CASE WHEN headcount_min IS NOT NULL AND headcount_min >= 500 THEN 1 ELSE 0 END) AS large_evidence
       FROM latest_size_evidence GROUP BY employer_domain
     ), classified AS (
       SELECT verified_jobs.id, verified_jobs.domain,
         CASE WHEN size_by_domain.small_evidence=1 AND size_by_domain.large_evidence=0 THEN 'small'
              WHEN size_by_domain.large_evidence=1 AND size_by_domain.small_evidence=0 THEN 'large'
              ELSE 'unknown' END AS bucket
       FROM verified_jobs LEFT JOIN size_by_domain
         ON size_by_domain.employer_domain=verified_jobs.domain
     )
     SELECT bucket, COUNT(*) AS jobs, COUNT(DISTINCT domain) AS employers
     FROM classified GROUP BY bucket`, [...freshnessParams, measuredAt],
  );
  const sizeEvidenceRows = await db.query<EmployerSizeEvidenceReference & { bucket: string }>(
    `WITH verified_jobs AS (
       SELECT jobs.id, board_sources.domain
       FROM jobs JOIN board_sources
         ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
       WHERE ${freshCondition}
     ), latest_size_evidence AS (
       SELECT evidence.* FROM employer_size_evidence AS evidence
       WHERE observed_at=(SELECT MAX(current.observed_at) FROM employer_size_evidence AS current
         WHERE current.employer_domain=evidence.employer_domain AND current.observed_at<=?)
     ), size_by_domain AS (
       SELECT employer_domain,
         MAX(CASE WHEN headcount_max IS NOT NULL AND headcount_max <= 50 THEN 1 ELSE 0 END) AS small_evidence,
         MAX(CASE WHEN headcount_min IS NOT NULL AND headcount_min >= 500 THEN 1 ELSE 0 END) AS large_evidence
       FROM latest_size_evidence GROUP BY employer_domain
     ), classified AS (
       SELECT verified_jobs.domain,
         CASE WHEN size_by_domain.small_evidence=1 AND size_by_domain.large_evidence=0 THEN 'small'
              WHEN size_by_domain.large_evidence=1 AND size_by_domain.small_evidence=0 THEN 'large'
              ELSE 'unknown' END AS bucket
       FROM verified_jobs LEFT JOIN size_by_domain
         ON size_by_domain.employer_domain=verified_jobs.domain
     )
     SELECT DISTINCT classified.bucket, evidence.evidence_id, evidence.employer_domain,
       evidence.source_id, evidence.evidence_url, evidence.evidence_kind,
       evidence.headcount_min, evidence.headcount_max, evidence.observed_at, evidence.receipt_sha256
     FROM classified JOIN latest_size_evidence AS evidence
       ON evidence.employer_domain=classified.domain
     ORDER BY classified.bucket, evidence.employer_domain, evidence.observed_at DESC`, [...freshnessParams, measuredAt],
  );

  const byReview = countsBy(
    reviewRows.map((row) => ({ key: row.review_status, n: row.n })),
  );
  const registryTotal = Object.values(byReview).reduce((sum, n) => sum + n, 0);
  const cohort = Object.fromEntries(cohortRows.map((row) => [row.cohort, {
    verified_open: Number(row.verified_open ?? 0),
    total_rows: Number(row.total_rows ?? 0),
    employers: Number(row.employers ?? 0),
  }]));
  const size = {
    small: { jobs: 0, employers: 0, evidence: [] as EmployerSizeEvidenceReference[] },
    large: { jobs: 0, employers: 0, evidence: [] as EmployerSizeEvidenceReference[] },
    unknown: { jobs: 0, employers: 0, evidence: [] as EmployerSizeEvidenceReference[] },
  };
  for (const row of sizeRows) {
    if (!(row.bucket in size)) continue;
    const bucket = size[row.bucket as keyof typeof size];
    bucket.jobs = Number(row.jobs ?? 0);
    bucket.employers = Number(row.employers ?? 0);
  }
  for (const row of sizeEvidenceRows) {
    if (!(row.bucket in size)) continue;
    size[row.bucket as keyof typeof size].evidence.push({
      evidence_id: row.evidence_id,
      employer_domain: row.employer_domain,
      source_id: row.source_id,
      evidence_url: row.evidence_url,
      evidence_kind: row.evidence_kind,
      headcount_min: row.headcount_min,
      headcount_max: row.headcount_max,
      observed_at: row.observed_at,
      receipt_sha256: row.receipt_sha256,
    });
  }
  const freshTotal = Number(verifiedCounts?.fresh ?? 0);
  const share = (largest: number) => freshTotal === 0 ? 0 : Number((largest / freshTotal).toFixed(4));
  const largestBy = (rows: ReadonlyArray<{ n: number }>) => rows.reduce((max, row) => Math.max(max, Number(row.n ?? 0)), 0);
  const sectorShares = verifiedBySector.map((row) => ({ n: Number(row.n) }));
  const providerShares = verifiedByProvider.map((row) => ({ n: Number(row.n) }));
  const boardShares = verifiedByBoard.map((row) => ({ n: Number(row.jobs) }));

  return {
    coverage: {
      measured_at: measuredAt,
      index_watermark: watermark,
      freshness_window_hours: VERIFIED_OPEN_FRESHNESS_WINDOW_HOURS,
      automation: {
        enabled: Number(control?.automation_enabled ?? 0) === 1,
        admission_enabled: Number(control?.admission_enabled ?? 0) === 1,
        stopped: Number(control?.stopped ?? 1) === 1,
      },
      distinct_boards: Number(distinct?.n ?? 0),
      boards_by_review_status: {
        approved: byReview.approved ?? 0,
        pending: byReview.pending ?? 0,
        retired: byReview.retired ?? 0,
      },
      jobs_by_sector: countsBy(sectorRows),
      jobs_by_provider: countsBy(providerRows),
      jobs_by_status: {
        open: Number(verifiedCounts?.open_total ?? 0),
        closed: Number(verifiedCounts?.closed ?? 0),
      },
      prove_or_retire: registryRows.map((row) => ({
        board_id: row.board_id,
        provider: row.provider,
        state: proveOrRetireState(row),
      })),
      verified_open: {
        total: Number(verifiedCounts?.open_total ?? 0),
        fresh: freshTotal,
        stale: Math.max(0, Number(verifiedCounts?.open_total ?? 0) - freshTotal),
        closed: Number(verifiedCounts?.closed ?? 0),
      },
      us_eligibility: eligibility,
      verified_open_by_sector: countsBy(verifiedBySector),
      job_sector_taxonomy: SECTOR_TAXONOMY,
      verified_open_sector_basis: "stable_job_row_sector_taxonomy_v1",
      verified_open_by_provider: countsBy(verifiedByProvider),
      verified_open_by_board: verifiedByBoard.map((row) => ({
        board_id: row.board_id,
        provider: row.provider,
        jobs: Number(row.jobs ?? 0),
      })),
      launch_registry: launchRegistry,
      launch_cohort: {
        verified_open: Number(cohort.launch?.verified_open ?? 0),
        total_rows: Number(cohort.launch?.total_rows ?? 0),
      },
      net_new_cohort: {
        verified_open: Number(cohort.net_new?.verified_open ?? 0),
        total_rows: Number(cohort.net_new?.total_rows ?? 0),
        employers: Number(cohort.net_new?.employers ?? 0),
      },
      unattributed_cohort: {
        verified_open: Number(cohort.unattributed?.verified_open ?? 0),
        total_rows: Number(cohort.unattributed?.total_rows ?? 0),
        employers: Number(cohort.unattributed?.employers ?? 0),
      },
      employer_size: size,
      concentration: {
        max_board_share: share(largestBy(boardShares)),
        max_provider_share: share(largestBy(providerShares)),
        max_sector_share: share(largestBy(sectorShares)),
      },
      geography_label: GEOGRAPHY_LABEL,
      pilot_window: {
        active: Number(pilotBudget?.window_active ?? 0) === 1,
        activation_sha256: pilotBudget?.activation_sha256 ?? null,
        policy_sha256: pilotBudget?.policy_sha256 ?? null,
        source_receipts_sha256: pilotBudget?.source_receipts_sha256 ?? null,
        deadline_at: pilotBudget?.window_deadline_at ?? null,
        current_ordinal: Number(pilotBudget?.current_ordinal ?? 0),
        requests: { used: Number(pilotBudget?.used_requests ?? 0), reserved: Number(pilotBudget?.reserved_requests ?? 0), max: Number(pilotBudget?.max_total_requests ?? 0) },
        bytes: { used: Number(pilotBudget?.used_bytes ?? 0), reserved: Number(pilotBudget?.reserved_bytes ?? 0), max: Number(pilotBudget?.max_total_bytes ?? 0) },
        runtime_ms: { used: Number(pilotBudget?.used_runtime_ms ?? 0), reserved: Number(pilotBudget?.reserved_runtime_ms ?? 0), max: Number(pilotBudget?.max_total_runtime_ms ?? 0) },
        candidates: { used: Number(pilotBudget?.used_candidates ?? 0), reserved: Number(pilotBudget?.reserved_candidates ?? 0), max: Number(pilotBudget?.max_total_candidates ?? 0) },
        admissions: { used: Number(pilotBudget?.used_admissions ?? 0), reserved: Number(pilotBudget?.reserved_admissions ?? 0), max: Number(pilotBudget?.max_total_admissions ?? 0) },
        operations: { used: Number(pilotBudget?.used_operations ?? 0), reserved: Number(pilotBudget?.reserved_operations ?? 0), max: Number(pilotBudget?.max_total_operations ?? 0) },
        remote_db: {
          logical_calls: { used: Number(pilotBudget?.used_remote_db_calls ?? 0), max: Number(pilotBudget?.max_remote_db_calls ?? 0) },
          command_bytes: { used: Number(pilotBudget?.used_remote_db_command_bytes ?? 0), max: Number(pilotBudget?.max_remote_db_command_bytes ?? 0) },
          result_bytes: { used: Number(pilotBudget?.used_remote_db_result_bytes ?? 0), max: Number(pilotBudget?.max_remote_db_result_bytes ?? 0) },
        },
        logical_storage_bytes: { used: Number(pilotBudget?.logical_storage_bytes ?? 0), max: Number(pilotBudget?.max_storage_bytes ?? 0) },
        billing_cost_usd: null,
        billing_cost_status: "unknown",
      },
      deployed_sha: readDeployedSha(),
      deployed_content_sha256: readDeployedContentSha256(),
      deployed_bundle_sha256: readDeployedBundleSha256(),
    },
    total: registryTotal,
    generatedAt: measuredAt,
  };
}
