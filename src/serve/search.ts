// Search execution: FTS5 MATCH over title+summary+location plus facet WHERE
// filters, offset pagination and the data-state watermark.
//
// Query shape (decision #10):
//
//   1. the user's `q` goes to FTS5 MATCH verbatim, so boolean operators, quoted
//      phrases and prefix forms all work;
//   2. if FTS5 rejects the syntax, the SAME string is retried as an escaped
//      literal (one quoted phrase, embedded quotes doubled) — a hostile `q`
//      answers 200 with matching-or-empty rows and can never produce a 5xx or
//      leak FTS/SQLite text;
//   3. if even the literal form is rejected, the result set is empty.
//
// Facets are plain WHERE filters — no per-family branching anywhere: a role
// family, sector or employment type is just a value in a column.
import type { D1Driver } from "../db/d1-driver";
import { CONFIRMED_US_CONDITION, JOB_COLUMNS, POLICY_DERIVED_METADATA_ONLY_SQL, SOURCE_ATTRIBUTION_SQL, type JobRow } from "./rows";
import type { SearchQuery } from "./params";
import { coverageMeasurementTime, FRESH_VERIFIED_OPEN_CONDITION, freshnessParameters } from "./coverage";

const SELECT_COLUMNS = `${JOB_COLUMNS.map((column) => `jobs.${column}`).join(", ")},
  ${POLICY_DERIVED_METADATA_ONLY_SQL} AS policy_derived_metadata_only,
  ${SOURCE_ATTRIBUTION_SQL} AS source_attribution_json`;

/** Stable ordering for offset pagination: newest first, identity as tiebreak. */
const ORDER_BY = "ORDER BY jobs.first_seen_at DESC, jobs.id ASC";

/** Timestamp used when the index holds no verified rows yet. */
export const EMPTY_WATERMARK = "1970-01-01T00:00:00.000Z";

type Predicate = { sql: string; params: unknown[] };

/** Escape a LIKE pattern so `%`/`_` in user input stay literal. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * The literal form of a user query: one quoted FTS5 phrase.
 *
 * FTS5 phrase syntax doubles embedded quotes, so the escaped form always parses
 * as a phrase of literal tokens (or as a phrase with no tokens, which matches
 * nothing rather than failing).
 */
export function escapeFtsLiteral(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** Does an error look like an FTS5 query problem (vs a real database failure)? */
export function isFtsSyntaxError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /fts5|syntax error|unterminated string|unknown special query/i.test(message);
}

/** WHERE fragments for every facet except `q`. */
function facetPredicates(query: SearchQuery): Predicate[] {
  const predicates: Predicate[] = [];
  if (query.usEligibility) {
    predicates.push({
      sql: query.usEligibility === "confirmed" ? CONFIRMED_US_CONDITION : `NOT COALESCE((${CONFIRMED_US_CONDITION}),0)`,
      params: [],
    });
  }
  if (query.status !== "all") {
    predicates.push({ sql: "jobs.status = ?", params: [query.status] });
  }
  const { roleFamily, sector, remoteStatus, employmentType, provider, boardId, location } =
    query.facets;
  if (roleFamily) predicates.push({ sql: "jobs.role_family = ?", params: [roleFamily] });
  if (sector) predicates.push({ sql: "jobs.sector = ?", params: [sector] });
  if (remoteStatus) predicates.push({ sql: "jobs.remote_status = ?", params: [remoteStatus] });
  if (employmentType) {
    predicates.push({ sql: "jobs.employment_type = ?", params: [employmentType] });
  }
  if (provider) predicates.push({ sql: "jobs.provider = ?", params: [provider] });
  if (boardId) predicates.push({ sql: "jobs.board_id = ?", params: [boardId] });
  if (location) {
    predicates.push({
      sql: "LOWER(jobs.location) LIKE ? ESCAPE '\\'",
      params: [`%${escapeLikePattern(location.toLowerCase())}%`],
    });
  }
  if (query.newSince) {
    predicates.push({ sql: "jobs.first_seen_at > ?", params: [query.newSince] });
  }
  return predicates;
}

function whereClause(predicates: readonly Predicate[]): string {
  return predicates.length ? `WHERE ${predicates.map((item) => item.sql).join(" AND ")}` : "";
}

function flatten(predicates: readonly Predicate[]): unknown[] {
  return predicates.flatMap((item) => item.params);
}

export type SearchResult = {
  rows: JobRow[];
  total: number;
  nextCursor: string | null;
  generatedAt: string;
  freshnessMeasuredAt?: string;
};

/** `v2.jobs.N` cursor for the page that starts at `offset` (decision #3). */
export function jobsCursor(offset: number): string {
  return `v2.jobs.${offset}`;
}

/**
 * Data-state watermark for `page.generated_at`.
 *
 * It is derived from the index (the newest verification) rather than the wall
 * clock, which keeps two things true: an unchanged index yields a byte-identical
 * representation (so ETag/304 works), and `new_since=<generated_at>` is a
 * correct incremental window over `first_seen_at`.
 */
export async function readWatermark(db: D1Driver): Promise<string> {
  const rows = await db.query<{ watermark: string | null }>(
    "SELECT MAX(jobs.last_verified_at) AS watermark FROM jobs",
  );
  const watermark = rows[0]?.watermark;
  return watermark && watermark.length ? watermark : EMPTY_WATERMARK;
}

async function queryPage(
  db: D1Driver,
  predicates: readonly Predicate[],
  match: string | null,
  limit: number,
  offset: number,
  freshness?: Predicate,
  freshFirst = false,
): Promise<{ rows: JobRow[]; total: number }> {
  const scoped: Predicate[] = match
    ? [
        ...predicates,
        {
          sql: "jobs.rowid IN (SELECT rowid FROM jobs_fts WHERE jobs_fts MATCH ?)",
          params: [match],
        },
      ]
    : [...predicates];
  const where = whereClause(scoped);
  const params = flatten(scoped);
  const [countRow] = await db.query<{ total: number }>(
    `SELECT COUNT(*) AS total FROM jobs ${where}`,
    params,
  );
  const selection = freshness ? `${SELECT_COLUMNS}, ${freshness.sql} AS currently_verified_open` : SELECT_COLUMNS;
  const ordering = freshFirst ? "ORDER BY currently_verified_open DESC, jobs.first_seen_at DESC, jobs.id ASC" : ORDER_BY;
  const rows = await db.query<JobRow>(
    `SELECT ${selection} FROM jobs ${where} ${ordering} LIMIT ? OFFSET ?`,
    [...(freshness?.params ?? []), ...params, limit, offset],
  );
  return { rows, total: Number(countRow?.total ?? 0) };
}

/**
 * Run one search request.
 *
 * The FTS retry ladder never surfaces FTS/SQLite text: a rejected raw query is
 * retried as a literal phrase, and a rejected phrase yields an empty page.
 */
export async function runSearch(
  db: D1Driver, query: SearchQuery, measuredAt = coverageMeasurementTime(),
): Promise<SearchResult> {
  // Indexed board lookup per matching job. The SAME predicate/clock as coverage,
  // evaluated in SQL before pagination, never a sort of an already-limited page.
  const freshness: Predicate | undefined = query.freshness ? {
    sql: `EXISTS (SELECT 1 FROM board_sources
      WHERE board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
        AND ${FRESH_VERIFIED_OPEN_CONDITION})`,
    params: freshnessParameters(measuredAt),
  } : undefined;
  const predicates = facetPredicates(query);
  if (query.freshness === "only" && freshness) predicates.push(freshness);
  const page = await (async (): Promise<{ rows: JobRow[]; total: number }> => {
    if (!query.q) return queryPage(db, predicates, null, query.limit, query.offset, freshness, query.freshness === "first");
    try {
      return await queryPage(db, predicates, query.q, query.limit, query.offset, freshness, query.freshness === "first");
    } catch (error) {
      if (!isFtsSyntaxError(error)) throw error;
      try {
        return await queryPage(
          db,
          predicates,
          escapeFtsLiteral(query.q),
          query.limit,
          query.offset,
          freshness,
          query.freshness === "first",
        );
      } catch (literalError) {
        if (!isFtsSyntaxError(literalError)) throw literalError;
        return { rows: [], total: 0 };
      }
    }
  })();

  const generatedAt = await readWatermark(db);
  const consumed = query.offset + page.rows.length;
  return {
    rows: page.rows,
    total: page.total,
    nextCursor: consumed < page.total ? jobsCursor(consumed) : null,
    generatedAt,
    ...(query.freshness ? { freshnessMeasuredAt: measuredAt } : {}),
  };
}

/** Fetch one job row by its stable id (the detail surface). */
export async function readJobById(db: D1Driver, id: string): Promise<JobRow | null> {
  const rows = await db.query<JobRow>(
    `SELECT ${SELECT_COLUMNS} FROM jobs WHERE jobs.id = ? LIMIT 1`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * Distinct facet values present in the index, grouped by parameter.
 *
 * This is the data half of facet-value validation: it is why a new role family
 * or sector needs no code (VAL-INV-014) while a typo still answers 400 instead
 * of silently returning nothing (decision #8).
 */
export async function readFacetVocabulary(db: D1Driver): Promise<Record<string, string[]>> {
  const rows = await db.query<{ field: string; value: string }>(
    `SELECT 'role_family' AS field, jobs.role_family AS value FROM jobs
     UNION SELECT 'sector', jobs.sector FROM jobs
     UNION SELECT 'remote_status', jobs.remote_status FROM jobs
     UNION SELECT 'employment_type', jobs.employment_type FROM jobs`,
  );
  const vocabulary: Record<string, string[]> = {};
  for (const row of rows) {
    const value = row.value ?? "";
    if (!value) continue;
    (vocabulary[row.field] ??= []).push(value);
  }
  return vocabulary;
}
