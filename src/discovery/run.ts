// Discovery CLI: one real (or fixture) discovery cycle.
//
//   pnpm discovery:collect -- --sources manifest/sources.json --out reports/discovery
//
// The cycle reads the permission receipts, gates every source (gated sources are
// never fetched), collects leads from the cleared ones, admits only
// evidence-carrying leads, dedupes them into employer entries, and persists the
// leads as `signals` rows. Artifacts land under `--out` as evidence; the DB
// target defaults to wrangler's LOCAL D1 state (never the live database unless
// `--remote` is passed explicitly).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isAccessMode } from "../../manifest/schema";
import { WranglerRemoteDriver } from "../db/d1-driver";
import { applySchema } from "../db/schema-loader";
import { createHttpTransport, type DiscoveryTransport } from "./collectors";
import { runDiscoveryCycle, sourceSectorCoverage } from "./pipeline";
import {
  SourceReceiptError,
  loadSourceReceipts,
  rereviewSource,
  writeSourceReceipts,
} from "./sources";
import { persistSignals } from "./signals-store";
import type { AccessMode, SourceReceipt } from "./types";

const USAGE = `discovery:collect — one signal-first discovery cycle (M2)

  --sources <path>    Receipt file (default manifest/sources.json).
  --out <dir>         Evidence output directory (default reports/discovery).
  --only <a,b>        Restrict to these source_ids (default: all receipts).
  --now <iso>         Cycle timestamp (default: now).
  --local             Persist leads to wrangler's LOCAL D1 (default).
  --remote            Persist leads to the live D1 database.
  --no-db             Write artifacts only; touch no database.
  --persist-to <dir>  Local persist root (share it with \`wrangler dev\`).
  --database <name>   Database name (default general-jobs-index).
  --apply-schema      Apply src/db/schema.sql to the local database first.
  --rereview <id>     Re-review ONE source: move reviewed_at/reviewed_by/access_mode
                      forward, keep the replaced revision in review_history, write
                      manifest/sources.json back, and stop (no collection).
  --access-mode <m>   access_mode for the re-review (default: unchanged).
  --reviewer <who>    reviewed_by for the re-review.
  --note <text>       Note recorded on the re-review revision.
  --help              Print this usage.

Only \`public_page\` sources are fetched; awaiting_permission and manual_import
sources are reported and skipped (decision #37).`;

export type DiscoveryCliOptions = {
  sourcesPath: string;
  outDir: string;
  only: string[] | null;
  now: string | null;
  mode: "local" | "remote" | "none";
  persistTo?: string;
  database: string;
  applySchema: boolean;
  rereview: string | null;
  accessMode: AccessMode | null;
  reviewer: string | null;
  note: string | null;
  help: boolean;
};

export function parseDiscoveryArgs(argv: string[]): DiscoveryCliOptions {
  const options: DiscoveryCliOptions = {
    sourcesPath: "manifest/sources.json",
    outDir: "reports/discovery",
    only: null,
    now: null,
    mode: "local",
    database: "general-jobs-index",
    applySchema: false,
    rereview: null,
    accessMode: null,
    reviewer: null,
    note: null,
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
    if (flag === "--") continue;
    else if (flag === "--sources") options.sourcesPath = value();
    else if (flag === "--out") options.outDir = value();
    else if (flag === "--only") options.only = value().split(",").map((id) => id.trim()).filter(Boolean);
    else if (flag === "--now") options.now = value();
    else if (flag === "--local") options.mode = "local";
    else if (flag === "--remote") options.mode = "remote";
    else if (flag === "--no-db") options.mode = "none";
    else if (flag === "--persist-to") options.persistTo = value();
    else if (flag === "--database") options.database = value();
    else if (flag === "--apply-schema") options.applySchema = true;
    else if (flag === "--rereview") options.rereview = value();
    else if (flag === "--access-mode") {
      const mode = value();
      if (!isAccessMode(mode)) throw new Error(`Unknown access_mode "${mode}".`);
      options.accessMode = mode;
    } else if (flag === "--reviewer") options.reviewer = value();
    else if (flag === "--note") options.note = value();
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

export type DiscoveryRunDependencies = {
  transport?: DiscoveryTransport;
  /** Report sink; defaults to writing JSON files under `outDir`. */
  writeArtifacts?: (outDir: string, files: Record<string, unknown>) => void;
};

function defaultWriteArtifacts(outDir: string, files: Record<string, unknown>): void {
  mkdirSync(outDir, { recursive: true });
  for (const [name, payload] of Object.entries(files)) {
    writeFileSync(join(outDir, name), `${JSON.stringify(payload, null, 2)}\n`);
  }
}

/**
 * SOURCE-level re-review (decision #32, VAL-MAN-005). Moves the receipt forward,
 * keeps the replaced revision in `review_history`, and names the manifest entries
 * that must retire (with a written receipt) when the new mode stops collection.
 */
function runRereview(options: DiscoveryCliOptions): number {
  const receipts = loadSourceReceipts(options.sourcesPath);
  const sourceId = options.rereview as string;
  const current = receipts.find((receipt) => receipt.source_id === sourceId);
  if (!current) {
    throw new SourceReceiptError(`Unknown source "${sourceId}" in ${options.sourcesPath}.`);
  }
  if (!current.access_mode) {
    throw new SourceReceiptError(`Source "${sourceId}" has no access_mode to revise.`);
  }
  const result = rereviewSource(receipts, sourceId, {
    reviewed_by: options.reviewer ?? `${current.reviewed_by ?? "unknown"} (re-review)`,
    reviewed_at: options.now ?? new Date().toISOString(),
    access_mode: options.accessMode ?? current.access_mode,
    ...(options.note ? { note: options.note } : {}),
  });
  writeSourceReceipts(options.sourcesPath, result.receipts);
  const affected = entriesForSource(sourceId);
  process.stdout.write(
    `${JSON.stringify(
      {
        rereviewed: sourceId,
        previous: result.previous,
        receipt: {
          access_mode: result.receipt.access_mode,
          reviewed_by: result.receipt.reviewed_by,
          reviewed_at: result.receipt.reviewed_at,
          review_history: result.receipt.review_history?.length ?? 0,
        },
        collection_stopped: result.collectionStopped,
        entries_requiring_retirement_receipt: affected,
      },
      null,
      2,
    )}\n`,
  );
  return 0;
}

/** Manifest entries fed by one source, when the manifest exists yet (M2 owns sources only). */
function entriesForSource(sourceId: string): string[] {
  const path = "manifest/boards.json";
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((entry) => entry as { board_id?: string; discovery?: { source_id?: string } })
      .filter((entry) => entry.discovery?.source_id === sourceId)
      .map((entry) => String(entry.board_id ?? ""));
  } catch {
    return [];
  }
}

export async function runDiscoveryCli(
  argv: string[],
  dependencies: DiscoveryRunDependencies = {},
): Promise<number> {
  const options = parseDiscoveryArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.rereview) {
    return runRereview(options);
  }
  const receipts: SourceReceipt[] = loadSourceReceipts(options.sourcesPath);
  const collectedAt = options.now ?? new Date().toISOString();
  const transport = dependencies.transport ?? createHttpTransport();
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt,
    ...(options.only ? { only: options.only } : {}),
  });

  let persisted: { inserted: number; skipped: number } | null = null;
  let signalsInDatabase: number | null = null;
  let driver: WranglerRemoteDriver | null = null;
  if (options.mode !== "none") {
    driver = new WranglerRemoteDriver({
      database: options.database,
      mode: options.mode,
      ...(options.persistTo ? { persistTo: options.persistTo } : {}),
    });
    if (options.applySchema && options.mode === "local") {
      await applySchema(driver);
    }
    persisted = await persistSignals(driver, cycle.leads);
    // `wrangler d1 execute --local` does not report per-statement changes, so the
    // honest count is read back from the database itself.
    const rows = await driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM signals");
    signalsInDatabase = Number(rows[0]?.n ?? 0);
  }

  const artifacts = {
    "leads.json": {
      collected_at: cycle.collected_at,
      sources_file: options.sourcesPath,
      lead_count: cycle.leads.length,
      leads: cycle.leads,
    },
    "employers.json": {
      collected_at: cycle.collected_at,
      employer_count: cycle.entries.length,
      employers: cycle.entries,
    },
    "sources-report.json": {
      collected_at: cycle.collected_at,
      sector_coverage: sourceSectorCoverage(receipts),
      outcomes: cycle.outcomes,
      rejected_leads: cycle.rejected,
      fetches: cycle.fetches,
      persisted,
      signals_in_database: signalsInDatabase,
    },
  };
  (dependencies.writeArtifacts ?? defaultWriteArtifacts)(options.outDir, artifacts);

  const summary = {
    collected_at: cycle.collected_at,
    sources: cycle.outcomes.map((outcome) => ({
      source_id: outcome.source_id,
      gate: outcome.gate,
      gate_reason: outcome.gate_reason,
      fetched: outcome.fetched,
      leads: outcome.leads_admitted,
      rejected: outcome.leads_rejected,
      error: outcome.error ?? null,
    })),
    leads: cycle.leads.length,
    employers: cycle.entries.length,
    rejected: cycle.rejected.length,
    fetches: cycle.fetches.length,
    persisted,
    signals_in_database: signalsInDatabase,
    out: options.outDir,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runDiscoveryCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`discovery:collect failed: ${String(error)}\n`);
      process.exit(1);
    },
  );
}
