// Offline fixture-corpus seeding for the read surfaces and the golden evals.
//
// `fixtures/corpus/search-corpus.json` is DATA (checked in, read-only): the
// fixture boards and job rows that make the read API verifiable without any
// network. This module loads it into D1 through the driver seam, using the same
// column vocabulary the ingest persistence layer writes — provenance, sector,
// geography label, `snapshot_run_id` — so corpus rows are shaped exactly like
// ingested rows (VAL-READ-007/008/009 read the same columns).
//
// Two deliberate properties:
//
//   * rows are identified by `job_corpus_*` ids and seeded idempotently (the
//     loader deletes that id space first, so re-seeding never duplicates), and
//   * `first_seen_at`/`last_seen_at`/`last_verified_at` are the seed run's
//     timestamp, which makes the corpus the newest data in the index — the
//     broad-term pagination pages therefore contain corpus rows (with their long
//     descriptions) rather than only the older lifecycle fixtures.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AtsProvider } from "../lib/provider-types";
import type { D1Driver, D1Statement } from "../db/d1-driver";
import { boardSourceId, registerBoardSource } from "./receipts";
import type { ManifestBoard } from "./manifest";

export const SEARCH_CORPUS_PATH = fileURLToPath(
  new URL("../../fixtures/corpus/search-corpus.json", import.meta.url),
);

/** Parser identity of corpus rows (they never came from a board fetch). */
export const CORPUS_PARSER_VERSION = "fixture-corpus-1.0";
/** Run identity of corpus rows. */
export const CORPUS_RUN_ID = "corpus-seed-1";

export type CorpusBoard = {
  employer: string;
  domain: string;
  sector: string;
  provider: AtsProvider;
  board_id: string;
  careers_url: string;
  evidence_url: string;
  review_status: "approved" | "pending" | "retired";
};

export type CorpusRow = {
  id: string;
  external_id: string;
  board_id: string;
  title: string;
  summary: string;
  description: string;
  location: string;
  remote_status: string;
  employment_type: string;
  role_family: string;
  status: "open" | "closed";
  closed_at: string | null;
  published_at: string | null;
  compensation: string;
  canonical_url: string;
};

export type SearchCorpus = {
  note: string;
  broad_terms: string[];
  boards: CorpusBoard[];
  rows: CorpusRow[];
};

export class CorpusError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorpusError";
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CorpusError("Search corpus entries must be JSON objects.");
  }
  return value as Record<string, unknown>;
}

function text(entry: Record<string, unknown>, field: string): string {
  const value = entry[field];
  if (typeof value !== "string") throw new CorpusError(`Search corpus field "${field}" must be text.`);
  return value;
}

function optionalText(entry: Record<string, unknown>, field: string): string | null {
  const value = entry[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new CorpusError(`Search corpus field "${field}" must be text.`);
  return value;
}

/** Read + validate the checked-in corpus (never a partial read). */
export function loadSearchCorpus(path = SEARCH_CORPUS_PATH): SearchCorpus {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new CorpusError(`Search corpus not found: ${path}.`);
  }
  const parsed = record(JSON.parse(raw) as unknown);
  const boards = (parsed.boards as unknown[] | undefined) ?? [];
  const rows = (parsed.rows as unknown[] | undefined) ?? [];
  if (!Array.isArray(boards) || !boards.length) {
    throw new CorpusError("Search corpus must declare at least one board.");
  }
  if (!Array.isArray(rows) || !rows.length) {
    throw new CorpusError("Search corpus must declare at least one row.");
  }
  const corpus: SearchCorpus = {
    note: typeof parsed.note === "string" ? parsed.note : "",
    broad_terms: Array.isArray(parsed.broad_terms) ? (parsed.broad_terms as string[]) : [],
    boards: boards.map((value) => {
      const entry = record(value);
      const review = text(entry, "review_status");
      if (review !== "approved" && review !== "pending" && review !== "retired") {
        throw new CorpusError(`Search corpus board has an unknown review_status "${review}".`);
      }
      return {
        employer: text(entry, "employer"),
        domain: text(entry, "domain"),
        sector: text(entry, "sector"),
        provider: text(entry, "provider") as AtsProvider,
        board_id: text(entry, "board_id"),
        careers_url: text(entry, "careers_url"),
        evidence_url: text(entry, "evidence_url"),
        review_status: review,
      };
    }),
    rows: rows.map((value) => {
      const entry = record(value);
      const status = text(entry, "status");
      if (status !== "open" && status !== "closed") {
        throw new CorpusError(`Search corpus row has an unknown status "${status}".`);
      }
      return {
        id: text(entry, "id"),
        external_id: text(entry, "external_id"),
        board_id: text(entry, "board_id"),
        title: text(entry, "title"),
        summary: text(entry, "summary"),
        description: text(entry, "description"),
        location: text(entry, "location"),
        remote_status: text(entry, "remote_status"),
        employment_type: text(entry, "employment_type"),
        role_family: text(entry, "role_family"),
        status,
        closed_at: optionalText(entry, "closed_at"),
        published_at: optionalText(entry, "published_at"),
        compensation: text(entry, "compensation"),
        canonical_url: text(entry, "canonical_url"),
      };
    }),
  };
  const boardIds = new Set(corpus.boards.map((board) => board.board_id));
  for (const row of corpus.rows) {
    if (!boardIds.has(row.board_id)) {
      throw new CorpusError(`Search corpus row ${row.id} references unknown board ${row.board_id}.`);
    }
  }
  return corpus;
}

export type CorpusSeedSummary = {
  seeded_at: string;
  boards: number;
  rows: number;
  open_rows: number;
  closed_rows: number;
  broad_terms: string[];
};

const INSERT_JOB_SQL = `INSERT INTO jobs (
  id, external_id, provider, source_id, board_id, title, role_family, location,
  remote_status, employment_type, compensation, canonical_url, apply_url, source,
  status, first_seen_at, last_seen_at, source_updated_at, published_at,
  last_verified_at, closed_at, raw_url, discovery_channel, evidence_url,
  parser_version, snapshot_run_id, sector, geography_status, description, summary,
  created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Row-level geography label, mirroring the ingest gate's honest labeling. */
function geographyStatusFor(row: CorpusRow): string {
  return row.remote_status === "Remote" ? "remote_us" : "us_location";
}

async function batchInChunks(driver: D1Driver, statements: D1Statement[], size = 50) {
  for (let index = 0; index < statements.length; index += size) {
    await driver.batch(statements.slice(index, index + size));
  }
}

/**
 * Seed the corpus (idempotent).
 *
 * The `job_corpus_%` id space is cleared first, so a re-seed replaces the corpus
 * instead of duplicating it, and the FTS triggers keep `jobs_fts` in step.
 */
export async function seedSearchCorpus(
  driver: D1Driver,
  options: { now?: string; corpusPath?: string } = {},
): Promise<CorpusSeedSummary> {
  const now = options.now ?? new Date().toISOString();
  const corpus = loadSearchCorpus(options.corpusPath);
  const boardsById = new Map(corpus.boards.map((board) => [board.board_id, board]));

  for (const board of corpus.boards) {
    const entry: ManifestBoard = {
      employer: board.employer,
      domain: board.domain,
      sector: board.sector,
      careers_url: board.careers_url,
      provider: board.provider,
      board_id: board.board_id,
      review_status: board.review_status,
    };
    await registerBoardSource(driver, entry, now);
  }

  await driver.run("DELETE FROM jobs WHERE id LIKE 'job\\_corpus\\_%' ESCAPE '\\'");

  const statements: D1Statement[] = corpus.rows.map((row) => {
    const board = boardsById.get(row.board_id);
    if (!board) throw new CorpusError(`Search corpus row ${row.id} has no board.`);
    const sourceId = boardSourceId(board.provider, board.board_id);
    return {
      sql: INSERT_JOB_SQL,
      params: [
        row.id,
        row.external_id,
        board.provider,
        sourceId,
        board.board_id,
        row.title,
        row.role_family,
        row.location,
        row.remote_status,
        row.employment_type,
        row.compensation,
        row.canonical_url,
        row.canonical_url,
        board.provider,
        row.status,
        now,
        now,
        row.published_at,
        row.published_at,
        now,
        row.closed_at,
        row.canonical_url,
        board.provider === "structured" ? "first_party_career_page" : "public_ats",
        board.evidence_url,
        CORPUS_PARSER_VERSION,
        CORPUS_RUN_ID,
        board.sector,
        geographyStatusFor(row),
        row.description,
        row.summary,
        now,
        now,
      ],
    };
  });
  await batchInChunks(driver, statements);

  const summary: CorpusSeedSummary = {
    seeded_at: now,
    boards: corpus.boards.length,
    rows: corpus.rows.length,
    open_rows: corpus.rows.filter((row) => row.status === "open").length,
    closed_rows: corpus.rows.filter((row) => row.status === "closed").length,
    broad_terms: corpus.broad_terms,
  };
  await recordCorpusRun(driver, summary);
  return summary;
}

/**
 * Record the seed as a RUN receipt (`ingestion_runs`).
 *
 * Corpus rows carry `snapshot_run_id = CORPUS_RUN_ID`, and every export row must
 * be walkable back to the run that produced it (VAL-PUB-004). Without this row
 * the corpus rows would name a run that no receipt table knows about; with it,
 * `SELECT run_key FROM ingestion_runs WHERE run_key = <row.snapshot_run_id>`
 * answers for every row the fixture world publishes. `metrics_json.kind` marks
 * the row as a seed receipt rather than an ingest cycle.
 */
export async function recordCorpusRun(
  driver: D1Driver,
  summary: CorpusSeedSummary,
): Promise<void> {
  await driver.run(
    `INSERT INTO ingestion_runs (run_key, started_at, completed_at, status, metrics_json)
      VALUES (?, ?, ?, 'seeded', ?)
      ON CONFLICT(run_key) DO UPDATE SET
        started_at=excluded.started_at, completed_at=excluded.completed_at,
        status='seeded', metrics_json=excluded.metrics_json`,
    [
      CORPUS_RUN_ID,
      summary.seeded_at,
      summary.seeded_at,
      JSON.stringify({
        kind: "corpus_seed",
        boards: summary.boards,
        rows: summary.rows,
        open_rows: summary.open_rows,
        closed_rows: summary.closed_rows,
      }),
    ],
  );
}
