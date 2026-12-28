// The ingest runner (architecture.md §6): ONE cycle =
//
//   load manifest → approved-only selection (pending/retired skipped, never
//   fetched) → per board: `fetchCanonicalBoard` via `canonicalEndpoint`
//   (pace + retry) → completeness gate → dedupe → ingestion-core plan →
//   canonical refresh store persist → `board_runs` receipt (requests/bytes/
//   status/counts) → manifest `last_fetched_at`/`last_status` write-back,
//
// all under one idempotent run key: the CLI run key is the Idempotency-Key, the
// `refresh_runs` storage key is the ported phase key
// (`phaseRefreshRunKey(runKey, "canonical")`, decision #21), and a re-run of the
// same key replays the stored summary as a NO-OP (no fetch, no DB mutation).
//
// CLI: `pnpm ingest -- --run-key <key>` (also `pnpm ingest --run-key <key>`).
// Default target is the LOCAL wrangler D1 (`--local`, the same state
// `wrangler dev` serves — the M1 fixture seeding path); real cycles pass
// `--remote`. See `library/ingest-runner.md`.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dedupeNormalizedJobs, paceCanonicalProviderRequest } from "../lib/ats-adapters";
import { paceReviewedHost } from "../discovery/host-pacing";
import { retryCanonicalFetch } from "../lib/canonical-fetch-retry";
import {
  persistCanonicalFailure,
  persistCanonicalSource,
  type CanonicalBoardSource,
  type SourceRefreshResult,
} from "../lib/canonical-refresh-store";
import { processSequentiallyIsolated } from "../lib/ingestion-core";
import {
  executeRefreshOnce,
  phaseRefreshRunKey,
  validRunKey,
  type StoredRefreshResponse,
} from "../lib/refresh-idempotency";
import type { D1Driver } from "../db/d1-driver";
import { WranglerRemoteDriver } from "../db/d1-driver";
import { D1RefreshRunStore } from "../db/refresh-run-store";
import { applySchema } from "../db/schema-loader";
import { measureFetch, type FetchCounters } from "./counters";
import type { GeographyRejectionCounter } from "../lib/job-normalization";
import type { AtsProvider } from "../lib/provider-types";
import {
  FixtureModeError,
  fixtureStepFetcher,
  fixtureSteps,
  type FixtureStep,
} from "./fixture-fetch";
import {
  applyManifestWriteBack,
  loadManifest,
  selectApprovedBoards,
  writeManifest,
  type BoardRunStatus,
  type ApprovedManifestBoard,
  type ManifestBoard,
  type SkippedBoard,
} from "./manifest";
import {
  boardSourceId,
  completeIngestionRun,
  recordBaselineRun,
  registerBoardSource,
  registerManifestEntries,
  startIngestionRun,
  writeBoardRunReceipt,
  type BoardRunReceipt,
} from "./receipts";

/** The one phase this runner executes (ported phase-key vocabulary, decision #21). */
export const INGEST_PHASE = "canonical" as const;

/** The committed board registry (M2 curates its contents; the runner reads it). */
export const DEFAULT_MANIFEST_PATH = fileURLToPath(
  new URL("../../manifest/boards.json", import.meta.url),
);

/**
 * The M1 fixture lifecycle (checked in, read-only).
 *
 * It is what a bare `pnpm ingest --run-key <key>` runs while `manifest/boards.json`
 * does not exist yet: the offline cohort that seeds the read-surface state
 * (22 postings for one board, then its smaller payload → ≥1 confirmed close with
 * ≥2 `job_closed` events sharing one `occurred_at`), one board configured to
 * fail, and a pending/retired entry so the approved-only gate stays observable.
 * Once M2 lands the registry, the same bare command fetches the real boards.
 */
export const FIXTURE_LIFECYCLE_MANIFEST_PATH = fileURLToPath(
  new URL("../../fixtures/manifests/read-surface-lifecycle.json", import.meta.url),
);

/** Ported run-level success threshold (oh-shi `refreshCanonicalBoards`). */
export const MINIMUM_SUCCESS_RATIO = 0.5;

/** Where the cycle's manifest came from (surfaced in the exit summary). */
export type ManifestSource = "arguments" | "registry" | "fixture-lifecycle";

export type ResolvedManifest = {
  entries: ManifestBoard[];
  manifestPath: string | null;
  source: ManifestSource;
  /** True while payloads are served from the fixture jail instead of the network. */
  fixtureMode: boolean;
};

export type ResolveManifestOptions = {
  /** In-memory entries (tests / caller-supplied) — wins over any path. */
  manifestEntries?: ManifestBoard[];
  /** Explicit `--manifest` path; null/undefined means "resolve the default". */
  manifestPath?: string | null;
  /** Force the fixture jail even for a real manifest (`--fixtures`). */
  fixtures?: boolean;
  /** The committed registry path (tests override it). */
  registryPath?: string;
  /** Injectable registry existence check (tests). */
  manifestExists?: (path: string) => boolean;
};

/**
 * Resolve the manifest the cycle reads.
 *
 *   * explicit entries or an explicit `--manifest` path → that manifest,
 *   * else the committed registry when it exists (M2+ real cycles),
 *   * else the checked-in M1 fixture lifecycle, which is also what makes the
 *     contract's bare `pnpm ingest --run-key <key>` seed offline in M1.
 */
export function resolveManifest(options: ResolveManifestOptions): ResolvedManifest {
  const manifestExists = options.manifestExists ?? existsSync;
  const registryPath = options.registryPath ?? DEFAULT_MANIFEST_PATH;
  if (options.manifestEntries) {
    return {
      entries: options.manifestEntries,
      manifestPath: options.manifestPath ?? null,
      source: "arguments",
      fixtureMode: options.fixtures === true,
    };
  }
  if (options.manifestPath) {
    return {
      entries: loadManifest(options.manifestPath),
      manifestPath: options.manifestPath,
      source: "arguments",
      fixtureMode: options.fixtures === true,
    };
  }
  if (manifestExists(registryPath)) {
    return {
      entries: loadManifest(registryPath),
      manifestPath: registryPath,
      source: "registry",
      fixtureMode: options.fixtures === true,
    };
  }
  return {
    entries: loadManifest(FIXTURE_LIFECYCLE_MANIFEST_PATH),
    manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
    source: "fixture-lifecycle",
    fixtureMode: true,
  };
}

export type IngestCycleOptions = {
  driver: D1Driver;
  runKey: string;
  /** In-memory manifest (tests); otherwise the resolved manifest file is read. */
  manifestEntries?: ManifestBoard[];
  manifestPath?: string | null;
  /** Injectable registry existence check (tests). */
  manifestExists?: (path: string) => boolean;
  /** Write `last_fetched_at`/`last_status` back to the manifest file (default true). */
  writeBackManifest?: boolean;
  /** Fetch implementation; defaults to the global `fetch`. */
  fetcher?: typeof fetch;
  /** Serve each board's payload from the fixture jail instead of the network. */
  fixtures?: boolean;
  /** Run clock (injectable for deterministic receipts). */
  clock?: () => string;
  /** Fencing proof for whole-board work owned by one bounded discovery pilot. */
  pilotExecution?: { activationSha256: string; owner: string; deadlineAt: string };
  /** Optional approved scope caps; oversized complete boards fail, never truncate. */
  maxCanonicalPostingsByProvider?: Partial<Record<AtsProvider, number>>;
  /** Progress lines go here (stderr in the CLI) — never to stdout. */
  logger?: (line: string) => void;
};

export type IngestRunSummary = {
  run_key: string;
  storage_key: string;
  phase: typeof INGEST_PHASE;
  manifest_source: ManifestSource;
  manifest_path: string | null;
  fixture_mode: boolean;
  started_at: string;
  completed_at: string;
  status: "success" | "partial_success" | "failed";
  boards: {
    approved: number;
    attempted: number;
    skipped: number;
    ok: number;
    failed: number;
    partial: number;
    quarantined: number;
  };
  requests: number;
  bytes: number;
  verified: number;
  opened: number;
  closed: number;
  /**
   * Postings the ported geography gate refused across the cycle (decision #27,
   * VAL-LIFE-005 / VAL-CROSS-002 step 9): the total plus the per-board counts
   * (only boards with a non-zero count are listed).
   */
  excluded_non_us: { total: number; by_board: Record<string, number> };
  success_ratio: number;
  required_success_ratio: number;
  skipped_boards: SkippedBoard[];
  receipts: BoardRunReceipt[];
};

export type IngestCycleExecution = {
  kind: "executed" | "replayed" | "duplicate_in_progress";
  runKey: string;
  storageKey: string;
  /** The cycle summary (null for `duplicate_in_progress` — nothing ran). */
  summary: IngestRunSummary | null;
  /** Manifest entries after the write-back (unchanged for a replay). */
  manifest: ManifestBoard[];
};

type CycleContext = {
  driver: D1Driver;
  runKey: string;
  storageKey: string;
  entries: ManifestBoard[];
  approved: ApprovedManifestBoard[];
  skipped: SkippedBoard[];
  manifestPath: string | null;
  manifestSource: ManifestSource;
  writeBackManifest: boolean;
  fixtureMode: boolean;
  maxCanonicalPostingsByProvider?: IngestCycleOptions["maxCanonicalPostingsByProvider"];
  fetcher: typeof fetch;
  clock: () => string;
  logger: (line: string) => void;
};

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

/**
 * `board_runs.status` for one board.
 *
 * `ok`          — complete payload, snapshot accepted, freshness advanced.
 * `quarantined` — completeness/mass guard tripped: zero job mutation.
 * `failed`      — the fetch (or the persist step) failed: attempt bookkeeping only.
 * `partial`     — the refresh completed but the store verified fewer rows than it
 *                 observed; defensive (a successful `persistCanonicalSource`
 *                 reports `verified === observed`, so today this is unreachable —
 *                 it exists so an under-verified success can never be reported
 *                 as `ok`).
 */
export function boardRunStatus(result: SourceRefreshResult): BoardRunStatus {
  if (result.status === "quarantined") return "quarantined";
  if (result.status === "failed") return "failed";
  return result.verified < result.observed ? "partial" : "ok";
}

async function readSnapshotCounts(
  driver: D1Driver,
  snapshotId: string,
): Promise<{ observed: number; missing: number } | null> {
  const [row] = await driver.query<{ observed: number; missing: number }>(
    `SELECT observed_open_count AS observed, missing_count AS missing
      FROM canonical_source_snapshots WHERE id=?`,
    [snapshotId],
  );
  return row ? { observed: Number(row.observed), missing: Number(row.missing) } : null;
}

/** The transport steps one board refresh walks, in order. */
function refreshSteps(context: CycleContext, entry: ManifestBoard): (FixtureStep | { kind: "live" })[] {
  return context.fixtureMode ? fixtureSteps(entry, context.runKey) : [{ kind: "live" }];
}

/**
 * The run id + timestamp one step persists under.
 *
 * A real cycle has exactly one step, so it uses the cycle's own run id and
 * timestamp verbatim. Fixture baselines replay the board's earlier payloads
 * under a derived run id and a slightly earlier timestamp, so the seeded state
 * reads as a real history: postings opened at T-1s and confirmed closed at T.
 */
function stepIdentity(
  context: CycleContext,
  stepCount: number,
  index: number,
  now: string,
): { runId: string; at: string } {
  if (index === stepCount - 1) return { runId: context.runKey, at: now };
  const offsetMs = (stepCount - index) * 1000;
  const parsed = Date.parse(now);
  const at = Number.isNaN(parsed) ? now : new Date(parsed - offsetMs).toISOString();
  return { runId: `${context.runKey}:baseline${index + 1}`, at };
}

/**
 * The fetch identity of one board.
 *
 * For the seven ATS families the board token IS the endpoint token, so this is
 * the source itself. A `structured` board is the one exception: the ported
 * convention stores a structured source's INDEX URL as its `boardId`, while the
 * manifest keeps a sanitizer-clean `board_id` (the employer's domain) and the
 * reviewed page in `careers_url` (VAL-MAN-015/016). The crawl entry is
 * therefore the reviewed `careers_url`; the board's IDENTITY (what `jobs` and
 * the receipts record) stays the manifest `board_id`.
 */
function fetchSourceFor(
  entry: ApprovedManifestBoard,
  source: CanonicalBoardSource,
): { provider: CanonicalBoardSource["provider"]; boardId: string } {
  if (entry.provider === "structured") {
    return { provider: source.provider, boardId: entry.careers_url };
  }
  return { provider: source.provider, boardId: source.boardId };
}

/**
 * Walk one board's refresh steps: fetch (pace + retry) → completeness gate →
 * dedupe → ingestion-core plan → persist. Counters accumulate across steps; the
 * returned result is the LAST step's (a real cycle has exactly one).
 */
async function runBoardSteps(
  context: CycleContext,
  entry: ApprovedManifestBoard,
  source: CanonicalBoardSource,
  counters: FetchCounters,
  geography: GeographyRejectionCounter,
  now: string,
): Promise<SourceRefreshResult> {
  const steps = refreshSteps(context, entry);
  let last: SourceRefreshResult | null = null;
  for (const [index, step] of steps.entries()) {
    // Offline seeding serves the checked-in fixture; live requests share the
    // reviewed per-host limit across boards and each paginated fetch.
    const baseFetch = step.kind === "live" ? context.fetcher : fixtureStepFetcher(step);
    const fetchImpl = step.kind === "live" ? ((async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const hostname = new URL(rawUrl).hostname.toLowerCase();
      const [cooldown] = await context.driver.query<{ cooldown_until: string }>(
        "SELECT cooldown_until FROM discovery_host_cooldowns WHERE hostname=?", [hostname],
      );
      if (cooldown && cooldown.cooldown_until > context.clock()) {
        throw new Error("reviewed_provider_retry_after_cooldown");
      }
      if (entry.provider === "workable" && baseFetch === fetch) {
        await paceCanonicalProviderRequest(entry.provider, fetch);
      }
      await paceReviewedHost(hostname, entry.rate_limit?.max_rps ?? 1);
      return baseFetch(input, init);
    }) as typeof fetch) : baseFetch;
    const measured = measureFetch(fetchImpl, counters);
    const complete = await retryCanonicalFetch(fetchSourceFor(entry, source), measured, 3, undefined, geography);
    // The ported adapters already dedupe their own output; the explicit second
    // pass documents the pipeline order and is a no-op on deduped rows.
    const jobs = dedupeNormalizedJobs(complete.jobs);
    const postingLimit = context.maxCanonicalPostingsByProvider?.[entry.provider];
    if (postingLimit !== undefined && jobs.length > postingLimit) {
      throw new Error("canonical_board_posting_limit_exceeded");
    }
    const identity = stepIdentity(context, steps.length, index, now);
    last = await persistCanonicalSource(context.driver, source, jobs, identity.at, identity.runId);
    // A baseline step's derived run id produced rows too, so it gets its own
    // run-bookkeeping row: every exported row's `snapshot_run_id` must resolve to
    // a receipt (VAL-PUB-004). Real cycles have one step and write none.
    if (index < steps.length - 1) {
      await recordBaselineRun(context.driver, identity.runId, identity.at, context.runKey, index + 1);
    }
  }
  if (!last) throw new FixtureModeError(`board ${entry.board_id} declared no refresh step.`);
  return last;
}

/**
 * Fetch + persist ONE board and return its receipt.
 *
 * The function never throws for a board-level failure: a fetch error becomes a
 * `failed` receipt (attempt bookkeeping only — freshness untouched), a guard
 * trip becomes a `quarantined` receipt with zero job mutation. Only a receipt
 * that cannot itself be written propagates (the cycle must not silently lose
 * one).
 */
async function refreshBoard(
  context: CycleContext,
  entry: ApprovedManifestBoard,
): Promise<BoardRunReceipt> {
  const { driver, runKey, clock } = context;
  const now = clock();
  const counters: FetchCounters = { requests: 0, bytes: 0 };
  // Geography accounting (decision #27, VAL-CROSS-002 step 9): the ported
  // `isUsEligible` gate is untouched; this counter rides ALONGSIDE the normalize
  // call so a non-US posting is receipted (`excluded_non_us`) instead of
  // silently absent.
  const geography: GeographyRejectionCounter = { excludedNonUs: 0 };
  const sourceId = await registerBoardSource(driver, entry, now);
  const source: CanonicalBoardSource = {
    id: sourceId,
    boardId: entry.board_id,
    provider: entry.provider,
  };
  const steps = refreshSteps(context, entry);

  let result: SourceRefreshResult;
  try {
    result = await runBoardSteps(context, entry, source, counters, geography, now);
  } catch (error) {
    try {
      result = await persistCanonicalFailure(driver, source, now, runKey, error);
    } catch (persistError) {
      // The persistence layer itself failed: receipt the truth, claim nothing.
      result = {
        sourceId,
        boardId: entry.board_id,
        provider: entry.provider,
        status: "failed",
        observed: 0,
        verified: 0,
        opened: 0,
        closed: 0,
        error: messageOf(persistError),
      };
    }
  }

  const counts = result.snapshotId ? await readSnapshotCounts(driver, result.snapshotId) : null;
  const receipt: BoardRunReceipt = {
    run_key: runKey,
    board_id: entry.board_id,
    board_source_id: sourceId,
    provider: entry.provider,
    employer: entry.employer,
    status: boardRunStatus(result),
    requests: counters.requests,
    bytes: counters.bytes,
    observed_open_count: counts?.observed ?? result.observed,
    missing_count: counts?.missing ?? 0,
    error: result.error ?? null,
    completed_at: now,
    verified: result.verified,
    opened: result.opened,
    closed: result.closed,
    observed: result.observed,
    snapshot_id: result.snapshotId ?? null,
    quarantine_reason: result.quarantineReason ?? null,
    excluded_non_us: geography.excludedNonUs,
  };
  await writeBoardRunReceipt(driver, receipt);
  context.logger(
    `board ${entry.board_id} (${entry.provider}) -> ${receipt.status}` +
      ` requests=${receipt.requests} bytes=${receipt.bytes}` +
      ` excluded_non_us=${receipt.excluded_non_us}` +
      (steps.length > 1 ? ` fixture_steps=${steps.length}` : "") +
      (receipt.error ? ` error=${receipt.error}` : ""),
  );
  return receipt;
}

/** Run the cycle itself (the work inside the idempotency claim). */
async function runCycle(
  context: CycleContext,
): Promise<StoredRefreshResponse<IngestRunSummary>> {
  const { driver, runKey, storageKey, approved, skipped, entries } = context;
  const startedAt = context.clock();
  await startIngestionRun(driver, runKey, startedAt);
  // Register EVERY manifest entry in the board registry (the coverage surface
  // and prove-or-retire read `board_sources`, not the manifest file). A
  // `pending`/`retired` entry registers `enabled=0`: visible in coverage's
  // review-status buckets (VAL-READ-026/028/029), never fetched, and never
  // receipted in `board_runs` (VAL-LIFE-050). Registration happens before the
  // fetch loop so the buckets are complete even in a cycle whose approved set
  // is empty — and in ONE batch, so a 127-entry manifest costs one driver
  // invocation instead of one per statement.
  await registerManifestEntries(driver, entries, startedAt);

  const fallbackReceipts: BoardRunReceipt[] = [];
  const { results } = await processSequentiallyIsolated(
    approved,
    (entry) => refreshBoard(context, entry),
    async (entry, error) => {
      // A board that failed outside the persistence layer still gets a receipt:
      // an attempted board is never silently absent from the cycle record.
      const receipt: BoardRunReceipt = {
        run_key: runKey,
        board_id: entry.board_id,
        board_source_id: boardSourceId(entry.provider, entry.board_id),
        provider: entry.provider,
        employer: entry.employer,
        status: "failed",
        requests: 0,
        bytes: 0,
        observed_open_count: 0,
        missing_count: 0,
        error: messageOf(error),
        completed_at: context.clock(),
        verified: 0,
        opened: 0,
        closed: 0,
        observed: 0,
        snapshot_id: null,
        quarantine_reason: null,
        excluded_non_us: 0,
      };
      fallbackReceipts.push(receipt);
      context.logger(`board ${entry.board_id} failed outside persistence: ${receipt.error}`);
    },
  );
  const receipts = [...results, ...fallbackReceipts].sort((left, right) =>
    left.board_id.localeCompare(right.board_id),
  );

  const ok = receipts.filter((receipt) => receipt.status === "ok").length;
  const partial = receipts.filter((receipt) => receipt.status === "partial").length;
  const failed = receipts.filter((receipt) => receipt.status === "failed").length;
  const quarantined = receipts.filter((receipt) => receipt.status === "quarantined").length;
  const requests = receipts.reduce((sum, receipt) => sum + receipt.requests, 0);
  const bytes = receipts.reduce((sum, receipt) => sum + receipt.bytes, 0);
  const verified = receipts.reduce((sum, receipt) => sum + receipt.verified, 0);
  const opened = receipts.reduce((sum, receipt) => sum + receipt.opened, 0);
  const closed = receipts.reduce((sum, receipt) => sum + receipt.closed, 0);
  // Geography accounting per board (decision #27): a posting the ported gate
  // refused is reported, never silently absent (VAL-LIFE-005 / VAL-CROSS-002
  // step 9). The counters travel in the receipt JSON (CLI exit summary,
  // `reports/cycle-<N>/run-receipts.json`) and in the run receipt's metrics.
  const excludedNonUsByBoard: Record<string, number> = {};
  for (const receipt of receipts) {
    if (receipt.excluded_non_us > 0) excludedNonUsByBoard[receipt.board_id] = receipt.excluded_non_us;
  }
  const excludedNonUs = receipts.reduce((sum, receipt) => sum + receipt.excluded_non_us, 0);
  const successRatio = receipts.length ? (ok + partial) / receipts.length : 0;
  // Ported run-level status (oh-shi `refreshCanonicalBoards.overall_status`).
  const status: IngestRunSummary["status"] =
    !receipts.length || successRatio < MINIMUM_SUCCESS_RATIO
      ? "failed"
      : ok + partial < receipts.length
        ? "partial_success"
        : "success";
  const completedAt = context.clock();

  const summary: IngestRunSummary = {
    run_key: runKey,
    storage_key: storageKey,
    phase: INGEST_PHASE,
    manifest_source: context.manifestSource,
    manifest_path: context.manifestPath,
    fixture_mode: context.fixtureMode,
    started_at: startedAt,
    completed_at: completedAt,
    status,
    boards: {
      approved: approved.length,
      attempted: receipts.length,
      skipped: skipped.length,
      ok,
      failed,
      partial,
      quarantined,
    },
    requests,
    bytes,
    verified,
    opened,
    closed,
    excluded_non_us: { total: excludedNonUs, by_board: excludedNonUsByBoard },
    success_ratio: successRatio,
    required_success_ratio: MINIMUM_SUCCESS_RATIO,
    skipped_boards: skipped,
    receipts,
  };

  await completeIngestionRun(
    driver,
    runKey,
    status,
    {
      boards_approved: summary.boards.approved,
      boards_attempted: summary.boards.attempted,
      boards_skipped: summary.boards.skipped,
      boards_by_status: {
        ok,
        failed,
        partial,
        quarantined,
        skipped: skipped.length,
      },
      requests,
      bytes,
      verified,
      opened,
      closed,
      excluded_non_us: { total: excludedNonUs, by_board: excludedNonUsByBoard },
      success_ratio: successRatio,
      required_success_ratio: MINIMUM_SUCCESS_RATIO,
      overall_status: status,
    },
    completedAt,
  );

  const outcomes = new Map<string, { last_fetched_at: string; last_status: BoardRunStatus }>();
  for (const receipt of receipts) {
    outcomes.set(receipt.board_id, {
      last_fetched_at: receipt.completed_at,
      last_status: receipt.status,
    });
  }
  const writtenBack = applyManifestWriteBack(entries, outcomes);
  context.entries = writtenBack;
  if (context.manifestPath && context.writeBackManifest) {
    writeManifest(context.manifestPath, writtenBack);
  }
  context.logger(
    `cycle ${runKey} ${status}: boards=${receipts.length} ok=${ok} quarantined=${quarantined}` +
      ` failed=${failed} skipped=${skipped.length} requests=${requests} bytes=${bytes}`,
  );

  return { completed: false, httpStatus: 200, body: summary };
}

/**
 * Run one ingest cycle under `runKey`.
 *
 * Throws `Error("Invalid Idempotency-Key.")` (ported message) for a malformed
 * key BEFORE any store or work interaction. A repeated key replays the stored
 * summary (`kind: "replayed"`) without fetching or writing anything; a key whose
 * first run is still in flight reports `duplicate_in_progress`.
 */
async function assertIngestPilotFence(
  driver: D1Driver,
  pilotExecution: IngestCycleOptions["pilotExecution"],
  now: () => string = () => new Date().toISOString(),
): Promise<void> {
  const at = now();
  const [window] = await driver.query<{ activation_sha256: string; window_active: number }>(
    "SELECT activation_sha256, window_active FROM discovery_pilot_budget WHERE id=1",
  );
  const [pilot] = await driver.query<{ activation_sha256: string; owner: string | null; lease_until: string | null; deadline_at: string | null }>(
    "SELECT activation_sha256, owner, lease_until, deadline_at FROM discovery_pilot_lock WHERE id=1",
  );
  const windowActive = Number(window?.window_active ?? 0) === 1;
  const leaseActive = Boolean(pilot?.owner && pilot.lease_until && Date.parse(pilot.lease_until) > Date.parse(at));
  if ((windowActive || leaseActive) && (!pilotExecution || !window || !pilot ||
      pilotExecution.activationSha256 !== window.activation_sha256 ||
      pilotExecution.activationSha256 !== pilot.activation_sha256 ||
      pilotExecution.owner !== pilot.owner || !leaseActive ||
      Date.parse(at) >= Date.parse(pilotExecution.deadlineAt))) {
    throw new Error("ingest_pilot_window_reserved");
  }
  if (pilotExecution && (!windowActive || !leaseActive ||
      pilotExecution.activationSha256 !== window?.activation_sha256 ||
      pilotExecution.activationSha256 !== pilot?.activation_sha256 ||
      pilotExecution.owner !== pilot?.owner)) throw new Error("activation_pilot_lease_lost");
}

export async function runIngestCycle(options: IngestCycleOptions): Promise<IngestCycleExecution> {
  const runKey = options.runKey;
  if (!validRunKey(runKey)) throw new Error("Invalid Idempotency-Key.");
  for (const limit of Object.values(options.maxCanonicalPostingsByProvider ?? {})) {
    if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 2000) {
      throw new Error("canonical_board_posting_limit_invalid");
    }
  }
  const cycleClock = options.clock ?? (() => new Date().toISOString());
  await assertIngestPilotFence(options.driver, options.pilotExecution, cycleClock);
  const manifest = resolveManifest({
    manifestEntries: options.manifestEntries,
    manifestPath: options.manifestPath,
    fixtures: options.fixtures,
    manifestExists: options.manifestExists,
  });
  // Fixture payloads are local-state material only: never let a fake board
  // reach the live database.
  if (
    manifest.fixtureMode &&
    options.driver instanceof WranglerRemoteDriver &&
    options.driver.target === "remote"
  ) {
    throw new FixtureModeError(
      "Refusing to run fixture payloads against the live D1: pass --local (or a real manifest).",
    );
  }
  const entries = manifest.entries;
  const baseFetcher = options.fetcher ?? fetch;
  const fencedFetcher = (async (request: Parameters<typeof fetch>[0], init?: RequestInit) => {
    await assertIngestPilotFence(options.driver, options.pilotExecution, cycleClock);
    return baseFetcher(request, init);
  }) as typeof fetch;
  // Approved-only selection (decision #25): `review_status === "approved"` is the
  // ONLY entry that reaches the fetch path — pending/retired boards are recorded
  // as skipped:not_approved and are never fetched or receipted.
  const { approved, skipped } = selectApprovedBoards(entries);
  const store = new D1RefreshRunStore<IngestRunSummary>(options.driver);
  const storageKey = await phaseRefreshRunKey(runKey, INGEST_PHASE);
  const context: CycleContext = {
    driver: options.driver,
    runKey,
    storageKey,
    entries,
    approved,
    skipped,
    manifestPath: manifest.manifestPath,
    manifestSource: manifest.source,
    // Fixture payloads are read-only material: their receipts live in the DB,
    // never as a rewrite of a checked-in fixture file.
    writeBackManifest: manifest.fixtureMode ? false : options.writeBackManifest !== false,
    fixtureMode: manifest.fixtureMode,
    maxCanonicalPostingsByProvider: options.maxCanonicalPostingsByProvider,
    fetcher: fencedFetcher,
    clock: cycleClock,
    logger: options.logger ?? (() => undefined),
  };
  const execution = await executeRefreshOnce<IngestRunSummary>(storageKey, store, () =>
    runCycle(context),
  );
  if (execution.kind === "duplicate_in_progress") {
    return { kind: "duplicate_in_progress", runKey, storageKey, summary: null, manifest: entries };
  }
  return {
    kind: execution.kind,
    runKey,
    storageKey,
    summary: execution.response.body,
    manifest: context.entries,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: pnpm ingest -- --run-key <key> [options]

  --run-key <key>     Idempotency-Key for the cycle (form ingest:<date>:<n>).
  --manifest <path>   Board registry (default manifest/boards.json; until M2 lands
                      it, a bare run uses the checked-in M1 fixture lifecycle).
  --remote            Write to the live D1 database.
  --local             Write to wrangler's LOCAL D1 state (the state
                      \`wrangler dev\` serves).
  --persist-to <dir>  Local persist root (shared with \`wrangler dev\`).
  --database <name>   D1 database name (default general-jobs-index).
  --fixtures          OFFLINE: serve each board's payload from the fixture jail
                      instead of the network (local seeding / CLI verification).
  --apply-schema      Apply src/db/schema.sql before the cycle (default: local only).
  --no-write-back     Do not update manifest last_fetched_at/last_status.
  --help              Print this message.

Target: a fixture-driven cycle (--fixtures, or the M1 fixture lifecycle) defaults
to --local; a real manifest/boards.json cycle defaults to --remote.`;

export type IngestCliOptions = {
  runKey: string | null;
  manifestPath: string | null;
  /** null = resolve from the manifest source (fixture → local, registry → remote). */
  mode: "local" | "remote" | null;
  persistTo?: string;
  database: string;
  fixtures: boolean;
  /** null = apply for the local target only. */
  applySchema: boolean | null;
  writeBackManifest: boolean;
  help: boolean;
};

/** Parse CLI flags; unknown flags are a hard error (never a silent default). */
export function parseIngestArgs(argv: string[]): IngestCliOptions {
  const options: IngestCliOptions = {
    runKey: null,
    manifestPath: null,
    mode: null,
    database: "general-jobs-index",
    fixtures: false,
    applySchema: null,
    writeBackManifest: true,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
      index += 1;
      return next;
    };
    if (flag === "--run-key") options.runKey = value();
    // pnpm forwards the `--` separator to the script verbatim, so both
    // `pnpm ingest -- --run-key k` and `pnpm ingest --run-key k` parse the same.
    else if (flag === "--") continue;
    else if (flag === "--manifest") options.manifestPath = value();
    else if (flag === "--remote") options.mode = "remote";
    else if (flag === "--local") options.mode = "local";
    else if (flag === "--persist-to") options.persistTo = value();
    else if (flag === "--database") options.database = value();
    else if (flag === "--fixtures") options.fixtures = true;
    else if (flag === "--apply-schema") options.applySchema = true;
    else if (flag === "--no-write-back") options.writeBackManifest = false;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

async function main(argv: string[]) {
  const options = parseIngestArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.runKey) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }
  // Format gate BEFORE the driver exists: a malformed key must not touch the
  // database at all (not even the idempotent schema apply).
  if (!validRunKey(options.runKey)) {
    process.stderr.write("ingest: Invalid Idempotency-Key.\n");
    return 1;
  }
  // Resolve the manifest BEFORE the driver so the target can follow it: fixture
  // payloads are local-state material, the committed registry is real work.
  const manifest = resolveManifest({
    manifestPath: options.manifestPath,
    fixtures: options.fixtures,
  });
  const mode = options.mode ?? (manifest.fixtureMode ? "local" : "remote");
  if (manifest.fixtureMode && mode === "remote") {
    process.stderr.write(
      "ingest: refusing to write fixture payloads to the live D1 (drop --remote, or pass a real manifest).\n",
    );
    return 1;
  }
  // The schema is applied automatically for the local target (its state may not
  // exist yet); the remote schema is applied by the deploy step (M3) unless
  // asked for explicitly here.
  const applySchemaFlag = options.applySchema ?? mode === "local";
  if (manifest.source === "fixture-lifecycle") {
    process.stderr.write(
      `ingest: manifest/boards.json not found; running the checked-in M1 fixture lifecycle (${manifest.manifestPath}).\n`,
    );
  }
  const driver = new WranglerRemoteDriver({
    database: options.database,
    mode,
    persistTo: options.persistTo,
  });
  if (applySchemaFlag) {
    process.stderr.write("ingest: applying the canonical schema (idempotent)\n");
    await applySchema(driver);
  }
  process.stderr.write(
    `ingest: driver=wrangler d1 execute ${options.database} --${mode}` +
      `${options.persistTo ? ` --persist-to ${options.persistTo}` : ""}\n`,
  );
  const execution = await runIngestCycle({
    driver,
    runKey: options.runKey,
    // The cycle resolves the same manifest the target decision above saw.
    manifestPath: options.manifestPath,
    writeBackManifest: options.writeBackManifest,
    fixtures: options.fixtures,
    logger: (line) => process.stderr.write(`ingest: ${line}\n`),
  });
  const output = {
    kind: execution.kind,
    run_key: execution.runKey,
    storage_key: execution.storageKey,
    target: mode,
    ...(execution.summary ?? {}),
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  return execution.kind === "duplicate_in_progress" ? 1 : 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`ingest: ${messageOf(error)}\n`);
      process.exitCode = 1;
    });
}
