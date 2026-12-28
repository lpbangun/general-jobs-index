// The atomic snapshot publisher (`pnpm publish:snapshot`, architecture.md §8).
//
// One publish is: build `next` from D1 → VERIFY counts + `snapshotFingerprint`
// (the ported helper, decision #42) → atomic rename onto the live path →
// regenerate `exports/{jobs.jsonl,changes.json}` FROM THE LIVE SNAPSHOT.
//
// Failure semantics the contract pins:
//   * a verification failure (count or fingerprint) aborts BEFORE any write to a
//     live path: the previous snapshot and both exports stay byte-identical and
//     keep serving (VAL-PUB-008/009/010);
//   * a crash between the build and the rename leaves the previous snapshot
//     intact; the staging file is inert (VAL-PUB-012);
//   * a crash between the rename and the export regeneration is DETECTABLE
//     (`checkExportConsistency`: stale exports disagree with the live snapshot)
//     and healed by re-running the publish (VAL-PUB-025, decision #43);
//   * an empty database publishes well-formed empty exports (VAL-PUB-024);
//   * nothing in this path touches the network (VAL-PUB-026): every byte comes
//     from the D1 driver seam.
//
// The publish is a RUN: it claims a unique run id (`publish:<generated_at>`,
// suffixed only if that id already exists), records it in `ingestion_runs` (the
// run-level receipt table, decision #25/#26 — `metrics_json.kind = "publish"`),
// and reports it as `meta.snapshot_run_id`, so `jq -r '.meta.snapshot_run_id'`
// walks back to a receipt row (VAL-PUB-004). Per-row `snapshot_run_id` stays the
// ingest run that last verified the row, which is what keeps rows byte-identical
// across a no-change re-publish (decision #44).
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { D1Driver } from "../db/d1-driver";
import { WranglerRemoteDriver } from "../db/d1-driver";
import { applySchema } from "../db/schema-loader";
import { readChangeFeed } from "../lib/change-feed";
import {
  JOB_COLUMNS,
  POLICY_DERIVED_METADATA_ONLY_SQL,
  type JobRow,
} from "../serve/rows";
import { projectChangeRow, type ChangeApiRow } from "../serve/changes";
import {
  EXPORT_LICENSE,
  checkExportConsistency,
  exportFingerprint,
  exportJobLine,
  exportJobRow,
  renderChangesJson,
  renderJobsJsonl,
  renderSnapshotJson,
  type ExportCounts,
  type SnapshotDocument,
} from "./exports";
import { publishPaths, REPO_ROOT, type PublishPaths } from "./paths";
import {
  loadScopeSource,
  resolveScopeSource,
  scopeForBoard,
  type RedistributionScope,
  type ScopeSource,
} from "./scope";

/** Ported reader row shape (the SQL aliases `src/lib/change-feed.ts` selects). */
type PortedChangeRow = {
  id: string;
  entityType: string;
  entityId: string;
  changeType: string;
  title: string;
  description: string;
  occurredAt: string;
  sourceUrl: string;
};

/** The ported reader's page bound; a full export walks pages of this size. */
export const CHANGE_PAGE_LIMIT = 100;
/** Loop guard: a feed that will not terminate is a defect, never a silent hang. */
const MAX_CHANGE_PAGES = 10_000;

/** Every job column the export projects, in one place (the API's own list). */
export const JOB_SELECT = `SELECT ${JOB_COLUMNS.join(", ")},
  ${POLICY_DERIVED_METADATA_ONLY_SQL} AS policy_derived_metadata_only
  FROM jobs ORDER BY id ASC`;

export type SnapshotSource = {
  driver: D1Driver;
  scopes: ReadonlyMap<string, RedistributionScope>;
  /** Publish timestamp (`meta.generated_at`). */
  generatedAt: string;
  /** Publish run id (`meta.snapshot_run_id`). */
  runId: string;
};

/** The build step (injectable so tests can inject a corrupted build). */
export type SnapshotBuilder = (source: SnapshotSource) => Promise<SnapshotDocument>;

export class PublishVerificationError extends Error {
  readonly code: "count_mismatch" | "fingerprint_mismatch";

  constructor(code: "count_mismatch" | "fingerprint_mismatch", message: string) {
    super(message);
    this.name = "PublishVerificationError";
    this.code = code;
  }
}

/** Raised by the crash-injection seams (tests only; the CLI never sets them). */
export class PublishInterrupted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishInterrupted";
  }
}

/** Every stored job row the export projects, in stable id order. */
export async function readJobRows(driver: D1Driver): Promise<JobRow[]> {
  return driver.query<JobRow>(JOB_SELECT);
}

/**
 * Every change event, walked with the PORTED reader (exclusive `(occurredAt, id)`
 * cursors) and mapped through the read API's own projection — so the exported
 * array is the API's change set by construction (VAL-PUB-007).
 */
export async function readChangeRows(driver: D1Driver): Promise<ChangeApiRow[]> {
  const rows: ChangeApiRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_CHANGE_PAGES; page += 1) {
    const params = new URLSearchParams({ limit: String(CHANGE_PAGE_LIMIT) });
    if (cursor) params.set("cursor", cursor);
    const feed = await readChangeFeed(driver, params);
    const pageRows = feed.data as PortedChangeRow[];
    const jobIds = [...new Set(pageRows
      .filter((row) => row.entityType === "job")
      .map((row) => row.entityId))];
    const metadataOnlyJobIds = jobIds.length
      ? new Set((await driver.query<{ jobId: string }>(
        `SELECT jobs.id AS jobId FROM jobs WHERE jobs.id IN (${jobIds.map(() => "?").join(", ")})
           AND ${POLICY_DERIVED_METADATA_ONLY_SQL}`,
        jobIds,
      )).map((row) => row.jobId))
      : new Set<string>();
    rows.push(...pageRows.map((row) =>
      projectChangeRow(row, row.entityType === "job" && metadataOnlyJobIds.has(row.entityId))));
    if (!feed.page.has_more) return rows;
    cursor = feed.page.next_cursor;
  }
  throw new Error(`The change feed did not terminate after ${MAX_CHANGE_PAGES} pages.`);
}

function countStatuses(rows: readonly JobRow[]): Pick<ExportCounts, "open" | "closed"> {
  let closed = 0;
  for (const row of rows) if (row.status === "closed") closed += 1;
  return { open: rows.length - closed, closed };
}

/**
 * Build the `next` snapshot from the database: rows projected through the read
 * API's projection (scoped by the board's redistribution grant), changes walked
 * through the ported reader, counts reconciled, fingerprint computed with the
 * ported helper over the export lines.
 */
export async function buildSnapshot(source: SnapshotSource): Promise<SnapshotDocument> {
  const jobRows = await readJobRows(source.driver);
  const jobs = jobRows.map((row) =>
    exportJobRow(row, scopeForBoard(source.scopes, row.board_id)),
  );
  const changes = await readChangeRows(source.driver);
  const counts: ExportCounts = {
    jobs: jobs.length,
    ...countStatuses(jobRows),
    changes: changes.length,
  };
  return {
    meta: {
      generated_at: source.generatedAt,
      snapshot_run_id: source.runId,
      snapshot_fingerprint: exportFingerprint(jobs.map(exportJobLine)),
      counts,
      license: EXPORT_LICENSE,
    },
    jobs,
    changes,
  };
}

function formatCounts(counts: ExportCounts | undefined): string {
  if (!counts) return "counts:missing";
  return `jobs:${counts.jobs},open:${counts.open},closed:${counts.closed},changes:${counts.changes}`;
}

function sameCounts(left: ExportCounts | undefined, right: ExportCounts): boolean {
  if (!left) return false;
  return (
    left.jobs === right.jobs &&
    left.open === right.open &&
    left.closed === right.closed &&
    left.changes === right.changes
  );
}

/** Count what a built snapshot ACTUALLY holds (never what its meta claims). */
export function countBuiltRows(built: SnapshotDocument): ExportCounts {
  const jobs = Array.isArray(built.jobs) ? built.jobs : [];
  const changes = Array.isArray(built.changes) ? built.changes : [];
  let closed = 0;
  for (const row of jobs) if (row.status === "closed") closed += 1;
  return { jobs: jobs.length, open: jobs.length - closed, closed, changes: changes.length };
}

/**
 * Verify a built snapshot against the source database state at snapshot time.
 *
 * Four checks, in order (VAL-PUB-008/009):
 *   1. the rows the built snapshot actually holds must match the counts
 *      recomputed from the source (a truncated or over-filled build is caught by
 *      the count, not by the fingerprint);
 *   2. the counts the build DECLARED must match the rows it holds;
 *   3. the declared fingerprint must be the digest of the built rows;
 *   4. the declared fingerprint must equal the fingerprint recomputed from the
 *      source — content, not just row counts.
 *
 * Any failure throws BEFORE the caller writes or renames anything.
 */
export async function verifySnapshot(
  built: SnapshotDocument,
  source: SnapshotSource,
): Promise<void> {
  const expected = await buildSnapshot(source);
  const builtCounts = countBuiltRows(built);
  const sourceCounts = expected.meta.counts;
  if (!sameCounts(builtCounts, sourceCounts)) {
    throw new PublishVerificationError(
      "count_mismatch",
      `publish verification failed: count mismatch (built snapshot ${formatCounts(builtCounts)} != source ${formatCounts(sourceCounts)})`,
    );
  }
  const declaredCounts = built.meta?.counts;
  if (!sameCounts(declaredCounts, builtCounts)) {
    throw new PublishVerificationError(
      "count_mismatch",
      `publish verification failed: count mismatch (built snapshot declares ${formatCounts(declaredCounts)} but holds ${formatCounts(builtCounts)})`,
    );
  }
  const declared = built.meta?.snapshot_fingerprint;
  const ownDigest = exportFingerprint(built.jobs.map(exportJobLine));
  if (declared !== ownDigest) {
    throw new PublishVerificationError(
      "fingerprint_mismatch",
      `publish verification failed: fingerprint mismatch (built snapshot declares ${String(declared)} but its rows digest to ${ownDigest})`,
    );
  }
  if (declared !== expected.meta.snapshot_fingerprint) {
    throw new PublishVerificationError(
      "fingerprint_mismatch",
      `publish verification failed: fingerprint mismatch (built snapshot ${declared} != source ${expected.meta.snapshot_fingerprint})`,
    );
  }
}

export type PublishReceipt = {
  kind: "publish";
  run_key: string;
  generated_at: string;
  completed_at: string;
  target: string;
  scope_source: string | null;
  scope_origin: string | null;
  counts: ExportCounts;
  snapshot_fingerprint: string;
  snapshot: { path: string; bytes: number };
  exports: {
    jobs: { path: string; lines: number; bytes: number };
    changes: { path: string; entries: number; bytes: number };
  };
};

export type PublishOptions = {
  driver: D1Driver;
  /** Publish layout (defaults to this repository). */
  paths?: PublishPaths;
  /** Resolved redistribution scopes; defaults to the resolved scope source. */
  scopes?: ReadonlyMap<string, RedistributionScope>;
  /** The scope source behind `scopes` (recorded in the receipt). */
  scopeSource?: ScopeSource | null;
  /** Publish timestamp (default: now). */
  generatedAt?: string;
  /** Publish run id (default: a unique `publish:<generated_at>` claim). */
  runId?: string;
  /** Build seam (tests inject a corrupted build). */
  builder?: SnapshotBuilder;
  /** Crash-injection seam: throw after the build, before the rename. */
  crashBeforeRename?: boolean;
  /** Crash-injection seam: throw after the rename, before the export write. */
  crashAfterRename?: boolean;
  /** Record the run receipt in `ingestion_runs` (default true). */
  recordReceipt?: boolean;
  /** Driver label recorded in the receipt (default: derived from the driver). */
  target?: string;
  logger?: (line: string) => void;
};

export type PublishResult = {
  runId: string;
  generatedAt: string;
  fingerprint: string;
  counts: ExportCounts;
  snapshotPath: string;
  jobsExportPath: string;
  changesExportPath: string;
  jobsLines: number;
  changeEntries: number;
  snapshotBytes: number;
  jobsBytes: number;
  changesBytes: number;
  receipt: PublishReceipt | null;
};

/** A unique, run-key-shaped publish id (`publish:<iso>`, suffixed on conflict). */
export async function claimPublishRunId(driver: D1Driver, generatedAt: string): Promise<string> {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = attempt === 0 ? `publish:${generatedAt}` : `publish:${generatedAt}:${attempt + 1}`;
    const existing = await driver.query<{ run_key: string }>(
      "SELECT run_key FROM ingestion_runs WHERE run_key=?",
      [candidate],
    );
    if (!existing.length) return candidate;
  }
  throw new Error(`Could not claim a unique publish run id for ${generatedAt}.`);
}

function targetOf(driver: D1Driver): string {
  const target = (driver as { target?: unknown }).target;
  return typeof target === "string" ? target : "miniflare";
}

async function writePublishReceipt(
  driver: D1Driver,
  receipt: PublishReceipt,
  startedAt: string,
): Promise<void> {
  await driver.run(
    `INSERT INTO ingestion_runs (run_key, started_at, completed_at, status, metrics_json)
      VALUES (?, ?, ?, 'published', ?)
      ON CONFLICT(run_key) DO UPDATE SET
        started_at=excluded.started_at, completed_at=excluded.completed_at,
        status='published', metrics_json=excluded.metrics_json`,
    [receipt.run_key, startedAt, receipt.completed_at, JSON.stringify(receipt)],
  );
}

async function fileSize(path: string): Promise<number> {
  const text = await readFile(path, "utf8");
  return Buffer.byteLength(text, "utf8");
}

/**
 * Clear the staging paths (best effort).
 *
 * Run at the start of every publish attempt, so residue from an interrupted
 * attempt (the inert `next` file, a half-staged export) is cleaned before the
 * new attempt writes — the residue is never served, never treated as published,
 * and never accumulates.
 */
export async function removeStaging(paths: PublishPaths): Promise<void> {
  await rm(paths.nextSnapshot, { force: true });
  await rm(paths.nextJobsExport, { force: true });
  await rm(paths.nextChangesExport, { force: true });
}

/**
 * Publish one snapshot: build → verify → atomic rename → exports → receipt.
 *
 * See the module header for the failure semantics. The exports are rendered from
 * the LIVE snapshot file (read back after the rename), which is what makes a
 * crash inside the export window a detectable, re-publish-healable state.
 */
export async function publishSnapshot(options: PublishOptions): Promise<PublishResult> {
  const paths = options.paths ?? publishPaths();
  const logger = options.logger ?? (() => undefined);
  const driver = options.driver;
  const scopeSource =
    options.scopeSource !== undefined ? options.scopeSource : resolveScopeSource({ root: paths.root });
  const scopes = options.scopes ?? scopeSource?.scopes ?? new Map<string, RedistributionScope>();
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const startedAt = generatedAt;
  const runId = options.runId ?? (await claimPublishRunId(driver, generatedAt));
  const source: SnapshotSource = { driver, scopes, generatedAt, runId };
  if (scopeSource) {
    logger(
      `scopes from ${scopeSource.origin} (${relative(paths.root, scopeSource.path) || scopeSource.path}), ${scopeSource.scopes.size} boards`,
    );
  } else {
    logger("no scope source found; every board is withheld (metadata_only)");
  }

  const builder = options.builder ?? buildSnapshot;
  await removeStaging(paths);
  const built = await builder(source);
  await verifySnapshot(built, source);
  logger(
    `verified counts=${formatCounts(built.meta.counts)} fingerprint=${built.meta.snapshot_fingerprint} run=${runId}`,
  );

  await mkdir(paths.snapshotDir, { recursive: true });
  await mkdir(paths.exportsDir, { recursive: true });
  await writeFile(paths.nextSnapshot, renderSnapshotJson(built), "utf8");
  if (options.crashBeforeRename) {
    throw new PublishInterrupted("simulated crash after the build, before the rename");
  }

  // The single atomic swap: the live path is never written in place.
  await rename(paths.nextSnapshot, paths.liveSnapshot);
  if (options.crashAfterRename) {
    throw new PublishInterrupted("simulated crash after the rename, before the export write");
  }

  // Exports regenerate FROM THE LIVE SNAPSHOT (the bytes just published).
  const live = JSON.parse(await readFile(paths.liveSnapshot, "utf8")) as SnapshotDocument;
  const jobsBody = renderJobsJsonl(live.jobs);
  const changesBody = renderChangesJson(live);
  await writeFile(paths.nextJobsExport, jobsBody, "utf8");
  await rename(paths.nextJobsExport, paths.jobsExport);
  await writeFile(paths.nextChangesExport, changesBody, "utf8");
  await rename(paths.nextChangesExport, paths.changesExport);

  const completedAt = new Date().toISOString();
  const receipt: PublishReceipt = {
    kind: "publish",
    run_key: runId,
    generated_at: generatedAt,
    completed_at: completedAt,
    target: options.target ?? targetOf(driver),
    scope_source: scopeSource ? relative(paths.root, scopeSource.path) || scopeSource.path : null,
    scope_origin: scopeSource?.origin ?? null,
    counts: live.meta.counts,
    snapshot_fingerprint: live.meta.snapshot_fingerprint,
    snapshot: {
      path: relative(paths.root, paths.liveSnapshot) || paths.liveSnapshot,
      bytes: await fileSize(paths.liveSnapshot),
    },
    exports: {
      jobs: {
        path: relative(paths.root, paths.jobsExport) || paths.jobsExport,
        lines: live.jobs.length,
        bytes: Buffer.byteLength(jobsBody, "utf8"),
      },
      changes: {
        path: relative(paths.root, paths.changesExport) || paths.changesExport,
        entries: live.changes.length,
        bytes: Buffer.byteLength(changesBody, "utf8"),
      },
    },
  };
  if (options.recordReceipt !== false) {
    await writePublishReceipt(driver, receipt, startedAt);
  }
  return {
    runId,
    generatedAt,
    fingerprint: live.meta.snapshot_fingerprint,
    counts: live.meta.counts,
    snapshotPath: paths.liveSnapshot,
    jobsExportPath: paths.jobsExport,
    changesExportPath: paths.changesExport,
    jobsLines: live.jobs.length,
    changeEntries: live.changes.length,
    snapshotBytes: receipt.snapshot.bytes,
    jobsBytes: receipt.exports.jobs.bytes,
    changesBytes: receipt.exports.changes.bytes,
    receipt: options.recordReceipt === false ? null : receipt,
  };
}

// ---------------------------------------------------------------------------
// CLI (`pnpm publish:snapshot`)
// ---------------------------------------------------------------------------

/** The local D1 state the documented dev services and seed commands share. */
export const DEFAULT_LOCAL_PERSIST_ROOT = ".wrangler/state/v3";

const USAGE = `Usage: pnpm publish:snapshot [options]

  --local             Publish from wrangler's LOCAL D1 state (default; offline).
  --remote            Publish from the live D1 database (real cycles).
  --persist-to <dir>  Local persist root (default ${DEFAULT_LOCAL_PERSIST_ROOT},
                      the state the dev services and the seed commands share).
  --database <name>   D1 database name (default general-jobs-index).
  --root <dir>        Publish root holding snapshot/ + exports/ (default: repo).
  --manifest <path>   Scope source (board -> redistribution). Defaults to
                      manifest/boards.json when it exists, else the checked-in
                      fixture scope file; unnamed boards are withheld.
  --apply-schema      Apply src/db/schema.sql first (default: local target only).
  --check             Read-only: report whether exports/ agrees with the live
                      snapshot; exit 1 when they disagree.
  --help              Print this message.

One publish: build next from D1 -> verify counts + fingerprint -> atomic rename
-> regenerate exports/jobs.jsonl + exports/changes.json from the live snapshot.
A verification failure aborts before anything live is touched.`;

export type PublishCliOptions = {
  mode: "local" | "remote";
  database: string;
  persistTo: string | null;
  root: string;
  scopePath: string | null;
  /** null = apply for the local target only. */
  applySchema: boolean | null;
  check: boolean;
  help: boolean;
};

export function parsePublishArgs(argv: string[]): PublishCliOptions {
  const options: PublishCliOptions = {
    mode: "local",
    database: "general-jobs-index",
    persistTo: null,
    root: REPO_ROOT,
    scopePath: null,
    applySchema: null,
    check: false,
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
    if (flag === "--local") options.mode = "local";
    else if (flag === "--remote") options.mode = "remote";
    else if (flag === "--persist-to") options.persistTo = value();
    else if (flag === "--database") options.database = value();
    else if (flag === "--root") options.root = value();
    else if (flag === "--manifest") options.scopePath = value();
    else if (flag === "--apply-schema") options.applySchema = true;
    else if (flag === "--check") options.check = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else if (flag === "--") continue;
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

/** The human receipt line the contract's evidence greps for. */
export function publishReceiptLine(result: PublishResult, root: string): string {
  const { counts } = result;
  const path = (value: string) => relative(root, value) || value;
  return (
    `publish: verified counts=jobs:${counts.jobs},open:${counts.open},closed:${counts.closed},changes:${counts.changes}` +
    ` fingerprint=${result.fingerprint} run=${result.runId}` +
    ` snapshot=${path(result.snapshotPath)} exports=${path(result.jobsExportPath)},${path(result.changesExportPath)}`
  );
}

export async function runPublishCli(argv: string[]): Promise<number> {
  const options = parsePublishArgs(argv);
  const write = (line: string) => process.stderr.write(`publish: ${line}\n`);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const paths = publishPaths(options.root);
  if (options.check) {
    const report = await checkExportConsistency(paths);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.consistent) {
      process.stderr.write(`publish: exports disagree with the live snapshot: ${report.problems.join("; ")}\n`);
      return 1;
    }
    process.stdout.write("publish: exports agree with the live snapshot.\n");
    return 0;
  }

  const scopeSource: ScopeSource | null = options.scopePath
    ? { path: options.scopePath, origin: "registry", scopes: loadScopeSource(options.scopePath) }
    : resolveScopeSource({ root: options.root });
  const applySchemaFlag = options.applySchema ?? options.mode === "local";
  const persistTo =
    options.mode === "local" ? (options.persistTo ?? DEFAULT_LOCAL_PERSIST_ROOT) : options.persistTo;
  const driver = new WranglerRemoteDriver({
    database: options.database,
    mode: options.mode,
    persistTo: persistTo ?? undefined,
    cwd: options.root,
  });
  if (applySchemaFlag) {
    write("applying the canonical schema (idempotent)");
    await applySchema(driver);
  }
  write(
    `driver=wrangler d1 execute ${options.database} --${options.mode}` +
      `${persistTo ? ` --persist-to ${persistTo}` : ""}`,
  );
  const result = await publishSnapshot({
    driver,
    paths,
    scopes: scopeSource?.scopes,
    scopeSource,
    target: options.mode,
    logger: write,
  });
  process.stdout.write(`${publishReceiptLine(result, paths.root)}\n`);
  if (result.receipt) process.stderr.write(`${JSON.stringify(result.receipt, null, 2)}\n`);
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runPublishCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`publish: ${message}\n`);
      process.exitCode = 1;
    });
}
