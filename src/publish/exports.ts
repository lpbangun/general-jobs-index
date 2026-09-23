// Export rendering (decisions #39–#44; VAL-PUB-001/002/003/007/014/015/016).
//
// `exports/jobs.jsonl` is PURE NDJSON: one job object per line, no meta line, one
// trailing newline (a zero-row publish is a valid zero-line file). Every row is
// the read API's own full projection — the same `projectJobRow(row, "full")` the
// detail surface serves (src/serve/rows.ts) — so the export and the API can never
// disagree on identity, status, provenance or freshness (VAL-PUB-021,
// VAL-CROSS-005). The only field the export adds is the redistribution decision:
// a `metadata_only` board's row has the `description` KEY REMOVED, never set to
// null or an empty string (decision #40, VAL-PUB-014).
//
// `exports/changes.json` carries the decided envelope
// `{meta:{generated_at, snapshot_run_id, snapshot_fingerprint, counts,
// license:{name, scope, notice}}, changes:[…]}`; the change entries are the read
// API's own change rows (src/serve/changes.ts projection of the ported reader),
// ordered by `(occurred_at ASC, id ASC)` — the exclusive cursor order
// (VAL-PUB-007).
//
// Re-publish stability (decision #44): rows are byte-identical across two
// publishes with no intervening content change; only `meta.generated_at` and
// `meta.snapshot_run_id` may differ. Rows never carry the publish run id — each
// row's `snapshot_run_id` stays the ingest run that last verified it.
import { readFile } from "node:fs/promises";
import { snapshotFingerprint } from "../lib/ingestion-core";
import type { ChangeApiRow } from "../serve/changes";
import { projectJobRow, type JobRow } from "../serve/rows";
import type { PublishPaths } from "./paths";
import type { RedistributionScope } from "./scope";

/** The exact DATA-LICENSE scope line (VAL-PUB-016; never paraphrased). */
export const LICENSE_SCOPE =
  "CC BY 4.0 applies only to project-owned material; source rights remain with their owners.";
export const LICENSE_NAME = "CC BY 4.0";
export const LICENSE_NOTICE =
  "Public JSON is not redistribution permission; per-board redistribution scope is reviewed in manifest/boards.json.";

export type ExportCounts = {
  jobs: number;
  open: number;
  closed: number;
  changes: number;
};

export type ExportLicense = { name: string; scope: string; notice: string };

export type ExportMeta = {
  generated_at: string;
  snapshot_run_id: string;
  snapshot_fingerprint: string;
  counts: ExportCounts;
  license: ExportLicense;
};

/** One export row: the API's full projection, scope-filtered. */
export type ExportJobRow = Record<string, unknown>;

/** The snapshot document the exports are rendered from. */
export type SnapshotDocument = {
  meta: ExportMeta;
  jobs: ExportJobRow[];
  changes: ChangeApiRow[];
};

export const EXPORT_LICENSE: ExportLicense = {
  name: LICENSE_NAME,
  scope: LICENSE_SCOPE,
  notice: LICENSE_NOTICE,
};

/**
 * Project one stored job row into its export representation.
 *
 * `metadata_only` boards (and boards no scope source names) never carry the
 * description key at all — the third-party text is not republished anywhere in
 * `exports/`, regardless of what `?fields=full` answers from the API.
 */
export function exportJobRow(row: JobRow, scope: RedistributionScope): ExportJobRow {
  const projected = projectJobRow(row, "full");
  if (scope !== "attribution") delete projected.description;
  return projected;
}

/** The canonical NDJSON line of one export row (stable key order). */
export function exportJobLine(row: ExportJobRow): string {
  return JSON.stringify(row);
}

/** Render the published NDJSON body: one line per row, trailing newline. */
export function renderJobsJsonl(rows: readonly ExportJobRow[]): string {
  if (!rows.length) return "";
  return `${rows.map(exportJobLine).join("\n")}\n`;
}

/**
 * The snapshot fingerprint: the PORTED `ingestion-core.snapshotFingerprint`
 * helper over the export rows' canonical lines (decision #42 — the helper is the
 * fingerprint source, never a re-derived formula).
 *
 * Its input columns are the exact bytes each row contributes to the export, so
 * the digest is content-addressed: a changed field changes the fingerprint, and a
 * publish with unchanged content reproduces the same value (VAL-PUB-009/019/020).
 */
export function exportFingerprint(lines: readonly string[]): string {
  return snapshotFingerprint([...lines]);
}

/** Render the decided `changes.json` envelope. */
export function renderChangesJson(document: SnapshotDocument): string {
  return `${JSON.stringify({ meta: document.meta, changes: document.changes }, null, 2)}\n`;
}

/** Render the internal snapshot document written to the live/staging path. */
export function renderSnapshotJson(document: SnapshotDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export type ExportSideState = {
  present: boolean;
  fingerprint: string | null;
  counts: ExportCounts | null;
  jobsLines: number | null;
};

export type ExportConsistency = {
  consistent: boolean;
  live: ExportSideState;
  exported: ExportSideState;
  problems: string[];
};

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function lineCount(path: string): Promise<number | null> {
  try {
    const text = await readFile(path, "utf8");
    if (!text.length) return 0;
    return text.replace(/\n$/, "").split("\n").length;
  } catch {
    return null;
  }
}

function countsOf(meta: unknown): ExportCounts | null {
  const counts = (meta as { counts?: Partial<ExportCounts> } | null)?.counts;
  if (!counts) return null;
  return {
    jobs: Number(counts.jobs ?? -1),
    open: Number(counts.open ?? -1),
    closed: Number(counts.closed ?? -1),
    changes: Number(counts.changes ?? -1),
  };
}

/**
 * Compare the published exports against the LIVE snapshot (decision #43).
 *
 * This is the detection half of the one non-atomic window (crash between the
 * rename and the export regeneration): a stale or missing export disagrees with
 * the live snapshot's fingerprint/counts and is reported as inconsistent — never
 * silently accepted. Re-running the publish heals it.
 */
export async function checkExportConsistency(paths: PublishPaths): Promise<ExportConsistency> {
  const problems: string[] = [];
  const snapshot = await readJson(paths.liveSnapshot);
  const changes = await readJson(paths.changesExport);
  const live: ExportSideState = {
    present: snapshot !== null,
    fingerprint: snapshot
      ? String((snapshot.meta as { snapshot_fingerprint?: unknown } | undefined)?.snapshot_fingerprint ?? "")
      : null,
    counts: countsOf(snapshot?.meta),
    jobsLines: null,
  };
  const exported: ExportSideState = {
    present: changes !== null,
    fingerprint: changes ? String((changes.meta as { snapshot_fingerprint?: unknown } | undefined)?.snapshot_fingerprint ?? "") : null,
    counts: countsOf(changes?.meta),
    jobsLines: await lineCount(paths.jobsExport),
  };
  if (!live.present) problems.push(`live snapshot missing at ${paths.liveSnapshot}`);
  if (!exported.present) problems.push(`changes export missing at ${paths.changesExport}`);
  if (live.present && exported.present && live.fingerprint !== exported.fingerprint) {
    problems.push(
      `export fingerprint ${exported.fingerprint} != live snapshot fingerprint ${live.fingerprint}`,
    );
  }
  if (live.counts && exported.counts) {
    for (const key of ["jobs", "open", "closed", "changes"] as const) {
      if (live.counts[key] !== exported.counts[key]) {
        problems.push(`export counts.${key} ${exported.counts[key]} != live snapshot ${live.counts[key]}`);
      }
    }
  } else if (live.present && exported.present) {
    problems.push("one side carries no counts object");
  }
  if (live.counts && exported.jobsLines !== null && live.counts.jobs !== exported.jobsLines) {
    problems.push(
      `jobs.jsonl has ${exported.jobsLines} lines but the live snapshot holds ${live.counts.jobs} jobs`,
    );
  }
  if (exported.present && exported.counts && exported.jobsLines !== null) {
    if (exported.counts.jobs !== exported.jobsLines) {
      problems.push(
        `jobs.jsonl has ${exported.jobsLines} lines but changes.json counts.jobs is ${exported.counts.jobs}`,
      );
    }
  }
  return { consistent: problems.length === 0, live, exported, problems };
}
