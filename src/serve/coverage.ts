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
//   * `deployed_sha` — the build identity the Worker was deployed with
//     (`__DEPLOYED_SHA__`, supplied by the bundler define). `null` when the
//     bundle carries no valid identity (a local/test bundle), never a guess.
import type { D1Driver } from "../db/d1-driver";
import { deployedSha } from "../lib/refresh-contract";

/** The honest dataset label (decision #15; served here and in `/llms.txt`). */
export const GEOGRAPHY_LABEL = "US-eligible postings, including global/unspecified remote";

/** Providers whose cycle-2 verdict is reported by `prove_or_retire` (decision #38). */
export const PROVE_OR_RETIRE_PROVIDERS = ["recruitee", "smartrecruiters"] as const;

export type ProveOrRetireState = "proven" | "retired" | "pending";

export type ProveOrRetireEntry = {
  board_id: string;
  provider: string;
  state: ProveOrRetireState;
};

export type CoveragePayload = {
  distinct_boards: number;
  boards_by_review_status: { approved: number; pending: number; retired: number };
  jobs_by_sector: Record<string, number>;
  jobs_by_provider: Record<string, number>;
  prove_or_retire: ProveOrRetireEntry[];
  geography_label: string;
  deployed_sha: string | null;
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
): Promise<CoverageResult> {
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

  const byReview = countsBy(
    reviewRows.map((row) => ({ key: row.review_status, n: row.n })),
  );
  const registryTotal = Object.values(byReview).reduce((sum, n) => sum + n, 0);

  return {
    coverage: {
      distinct_boards: Number(distinct?.n ?? 0),
      boards_by_review_status: {
        approved: byReview.approved ?? 0,
        pending: byReview.pending ?? 0,
        retired: byReview.retired ?? 0,
      },
      jobs_by_sector: countsBy(sectorRows),
      jobs_by_provider: countsBy(providerRows),
      prove_or_retire: registryRows.map((row) => ({
        board_id: row.board_id,
        provider: row.provider,
        state: proveOrRetireState(row),
      })),
      geography_label: GEOGRAPHY_LABEL,
      deployed_sha: readDeployedSha(),
    },
    total: registryTotal,
    generatedAt: watermark,
  };
}
