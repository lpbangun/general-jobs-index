// Run receipts (decision #25/#26, architecture.md §4.1):
//
//   * `ingestion_runs` — one row per cycle (run-level receipt: `run_key`,
//     `started_at`, `completed_at`, `status`, `metrics_json`).
//   * `board_runs` — one row per ATTEMPTED board with the request/byte counters
//     and the observed/missing counts. Skipped (`pending`/`retired`) boards get
//     NO row here; they are listed in the run receipt only (VAL-LIFE-050/053).
//
// Both tables are keyed by `run_key` (the CLI run key, form `ingest:<date>:<n>`),
// so a cycle's receipts are reconstructable with one join (VAL-CYC-007/008).
import type { D1Driver, D1Statement } from "../db/d1-driver";
import type { AtsProvider } from "../lib/provider-types";
import type { BoardRunStatus, ManifestBoard } from "./manifest";

/** A per-board receipt row plus the ported per-result fields (VAL-LIFE-053). */
export type BoardRunReceipt = {
  run_key: string;
  board_id: string;
  board_source_id: string;
  provider: AtsProvider;
  employer: string;
  status: BoardRunStatus;
  requests: number;
  bytes: number;
  observed_open_count: number;
  missing_count: number;
  error: string | null;
  completed_at: string;
  /** Ported `SourceRefreshResult` counters (persisted with the receipt JSON). */
  verified: number;
  opened: number;
  closed: number;
  observed: number;
  snapshot_id: string | null;
  quarantine_reason: string | null;
  /**
   * Postings the ported `isUsEligible` gate refused for this board in this
   * attempt (decision #27, VAL-LIFE-005 / VAL-CROSS-002 step 9): the count is
   * observed through the additive counter passed ALONGSIDE the normalize call,
   * so a non-US posting is receipted instead of vanishing. `board_runs` has no
   * column for it (the schema is pinned by VAL-LIFE-053); the number travels in
   * the receipt JSON (CLI exit summary, `reports/cycle-<N>/run-receipts.json`)
   * and in the run receipt's `metrics_json`.
   */
  excluded_non_us: number;
};

/**
 * `board_sources.id` for a manifest board: deterministic, unique per
 * (provider, board_id), and stable across cycles — the persistence layer only
 * ever UPDATEs a `board_sources` row, so the runner must register it first.
 */
export function boardSourceId(provider: AtsProvider, boardId: string): string {
  const safe = `${provider}:${boardId}`.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 180);
  return `source_${safe}`;
}

/**
 * The registry identity of a manifest entry that carries NO committed
 * resolution (`pending`): its domain, else its employer name. Deterministic and
 * stable across cycles, so re-registering the entry updates the same row.
 */
export function uncommittedSourceId(entry: {
  domain?: string | null;
  employer?: string | null;
}): string {
  const key = (entry.domain || entry.employer || "").trim().toLowerCase();
  const safe = `unresolved:${key}`.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 180);
  return `source_${safe}`;
}

/**
 * The `board_sources` identity of ANY manifest entry — the committed
 * `provider:board_id` pair when the entry has one, else the uncommitted form.
 */
export function manifestSourceId(entry: ManifestBoard): string {
  return entry.provider && entry.board_id
    ? boardSourceId(entry.provider, entry.board_id)
    : uncommittedSourceId(entry);
}

/**
 * The `board_sources` registry statements for ONE manifest entry (the body of
 * `registerManifestEntry`, split out so the whole manifest can be registered in
 * ONE driver batch instead of one statement per call):
 *
 *   * an entry that gained its committed resolution drops the uncommitted
 *     placeholder row it used to occupy (scoped to `board_id IS NULL`, so a
 *     committed board of the same employer is never touched);
 *   * then the registry upsert — `enabled=1` for `approved` (the only fetchable
 *     state), `enabled=0` for `pending`/`retired`.
 */
export function manifestRegistryStatements(entry: ManifestBoard, now: string): D1Statement[] {
  const committed = entry.provider !== null && entry.board_id !== null;
  const id = manifestSourceId(entry);
  const approved = entry.review_status === "approved";
  const statements: D1Statement[] = [];
  if (committed && id !== uncommittedSourceId(entry)) {
    statements.push({
      sql: "DELETE FROM board_sources WHERE id=? AND board_id IS NULL",
      params: [uncommittedSourceId(entry)],
    });
  }
  statements.push({
    sql: `INSERT INTO board_sources (
      id, board_id, provider, employer, domain, careers_url, sector,
      review_status, enabled, discovery_status, first_discovered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET
      board_id=excluded.board_id, provider=excluded.provider,
      employer=excluded.employer, domain=excluded.domain,
      careers_url=excluded.careers_url, sector=excluded.sector,
      review_status=excluded.review_status, enabled=excluded.enabled,
      discovery_status=excluded.discovery_status`,
    params: [
      id,
      entry.board_id,
      entry.provider ?? "",
      entry.employer,
      entry.domain,
      entry.careers_url,
      entry.sector,
      entry.review_status,
      approved ? 1 : 0,
      approved ? "active" : "not_approved",
      now,
    ],
  });
  return statements;
}

/**
 * Register EVERY manifest entry in `board_sources` (the registry the coverage
 * surface and prove-or-retire read — decisions #16/#45).
 *
 * The read surfaces compare their three review-status buckets against the whole
 * manifest (`VAL-READ-026/028/029`), so a `pending` or `retired` entry must be
 * VISIBLE in the registry, never hidden to flatter coverage:
 *
 *   * an `approved` entry registers `enabled=1` (the only fetchable state);
 *   * a `pending`/`retired` entry registers `enabled=0` with `board_id` NULL
 *     (no committed resolution) or its committed id (a retired board keeps the
 *     id its receipt is filed under) — it is never fetched, never receipted in
 *     `board_runs` (decision #25), and its NULL board_id keeps
 *     `COUNT(DISTINCT board_id)` = the committed-board count (decision #45).
 *
 * Freshness columns (`last_attempted_at`, `last_successful_at`, `last_error`,
 * `consecutive_failures`, the quarantine pointers) belong to the persistence
 * layer and are never touched here.
 */
export async function registerManifestEntry(
  driver: D1Driver,
  entry: ManifestBoard,
  now: string,
): Promise<string> {
  for (const statement of manifestRegistryStatements(entry, now)) {
    await driver.run(statement.sql, statement.params);
  }
  return manifestSourceId(entry);
}

/**
 * Register the WHOLE manifest in ONE `driver.batch` — the runner's cycle-start
 * registration and the offline registry seed both use this so a 127-entry
 * manifest costs one driver invocation, not one per statement (the wrangler
 * driver spawns a ~3-6 s CLI process per call). Statement order per entry is
 * preserved (placeholder cleanup, then upsert).
 */
export async function registerManifestEntries(
  driver: D1Driver,
  entries: readonly ManifestBoard[],
  now: string,
): Promise<void> {
  const statements = entries.flatMap((entry) => manifestRegistryStatements(entry, now));
  if (statements.length === 0) return;
  await driver.batch(statements);
}

/**
 * Register (or re-register) the `board_sources` row for an approved board.
 *
 * Manifest fields are refreshed from the entry; freshness columns
 * (`last_attempted_at`, `last_successful_at`, `last_error`,
 * `consecutive_failures`, the quarantine pointers) belong to the persistence
 * layer and are never touched here.
 */
export async function registerBoardSource(
  driver: D1Driver,
  entry: ManifestBoard,
  now: string,
): Promise<string> {
  if (!entry.provider || !entry.board_id) {
    throw new Error(
      `registerBoardSource requires an approved board with a committed provider/board_id ` +
        `(got provider=${JSON.stringify(entry.provider)}, board_id=${JSON.stringify(entry.board_id)}).`,
    );
  }
  return registerManifestEntry(driver, entry, now);
}

/**
 * Persist one board receipt. Upsert on `(run_key, board_id)` so a re-run of the
 * same cycle key cannot double-receipt a board.
 */
export async function writeBoardRunReceipt(
  driver: D1Driver,
  receipt: BoardRunReceipt,
): Promise<void> {
  await driver.run(
    `INSERT INTO board_runs (
      run_key, board_id, status, requests, bytes, observed_open_count,
      missing_count, error, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_key, board_id) DO UPDATE SET
      status=excluded.status, requests=excluded.requests, bytes=excluded.bytes,
      observed_open_count=excluded.observed_open_count,
      missing_count=excluded.missing_count, error=excluded.error,
      completed_at=excluded.completed_at`,
    [
      receipt.run_key,
      receipt.board_id,
      receipt.status,
      receipt.requests,
      receipt.bytes,
      receipt.observed_open_count,
      receipt.missing_count,
      receipt.error,
      receipt.completed_at,
    ],
  );
}

/** Open the run-level receipt. `status` stays `running` until the cycle ends. */
export async function startIngestionRun(
  driver: D1Driver,
  runKey: string,
  startedAt: string,
): Promise<void> {
  await driver.run(
    `INSERT INTO ingestion_runs (run_key, started_at, completed_at, status, metrics_json)
      VALUES (?, ?, NULL, 'running', '{}')
      ON CONFLICT(run_key) DO UPDATE SET
        started_at=excluded.started_at, completed_at=NULL, status='running',
        metrics_json='{}'`,
    [runKey, startedAt],
  );
}

/** Close the run-level receipt with the cycle's reconciled totals. */
export async function completeIngestionRun(
  driver: D1Driver,
  runKey: string,
  status: string,
  metrics: Record<string, unknown>,
  completedAt: string,
): Promise<void> {
  await driver.run(
    `UPDATE ingestion_runs SET completed_at=?, status=?, metrics_json=?
      WHERE run_key=?`,
    [completedAt, status, JSON.stringify(metrics), runKey],
  );
}

/**
 * Record one FIXTURE BASELINE refresh as a run-bookkeeping row.
 *
 * The M1 fixture lifecycle replays a board's earlier payloads inside one cycle,
 * each under a derived run id (`<cycle>:baseline<n>`, §6). Those steps produce
 * job rows, so their run ids must be walkable from the exports exactly like a
 * cycle's own run id (VAL-PUB-004: every export row's `snapshot_run_id` resolves
 * to a receipt row). The row is marked `kind: "fixture_baseline"` so it can never
 * be mistaken for a cycle — real cycles have exactly one step and therefore write
 * no baseline row at all.
 *
 * The derived id carries the STEP index, not a board, so every board whose
 * fixture history is at least that long shares it: the receipt names the cycle
 * and the step, never a single board.
 */
export async function recordBaselineRun(
  driver: D1Driver,
  runId: string,
  at: string,
  cycleRunKey: string,
  step: number,
): Promise<void> {
  await driver.run(
    `INSERT INTO ingestion_runs (run_key, started_at, completed_at, status, metrics_json)
      VALUES (?, ?, ?, 'baseline', ?)
      ON CONFLICT(run_key) DO UPDATE SET
        started_at=excluded.started_at, completed_at=excluded.completed_at,
        status='baseline', metrics_json=excluded.metrics_json`,
    [
      runId,
      at,
      at,
      JSON.stringify({ kind: "fixture_baseline", cycle_run_key: cycleRunKey, step }),
    ],
  );
}
