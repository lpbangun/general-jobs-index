// Golden-retrieval eval gate (D2; VAL-EVAL-001…009) — the `pnpm eval` entrypoint.
//
// This file is the eval BOOTSTRAP and the eval SUITE at once:
//
//   * it arms the fetch-thrower jail before anything else runs, so a green run
//     is proof that no eval code path touched the network (VAL-EVAL-006): the
//     first case proves the jail bites, the last one proves the recorded calls
//     never target a host listed in `tests/fixtures/forbidden-hosts.json`;
//   * it seeds the checked-in fixtures into a miniflare D1 (the fixture
//     lifecycle cycle + `fixtures/corpus/search-corpus.json`) through the same
//     helper the offline read-API tests use — `tests/helpers/serve.ts` — and
//   * it replays every frozen query in `evals/golden-queries.json` through the
//     REAL read API (`src/serve/worker.ts` → `src/serve/search.ts`), whose
//     retrieval path is an FTS5 `MATCH` against `jobs_fts`
//     (`tokenize='porter unicode61'`) — never a string-equality lookup
//     (VAL-EVAL-004).
//
// The two D2 fixture boards `aboutYou` + `workday` are additionally checked
// against the HARDCODED expected values in `FIXTURE_BOARD_ACCURACY` below
// (VAL-EVAL-003): each board's complete row set and three frozen search values
// are compared for exact equality against values written out in this file.
//
// Fail-closed: every frozen entry must pin non-empty `expected_row_ids`, a miss
// fails its case, and a failing case makes `tsx evals/run.ts` exit non-zero —
// which turns the D1 chain `pnpm typecheck && pnpm eval && pnpm build` red
// (VAL-EVAL-007/009). The cases also run under the node:test runner through the
// `evals/golden-queries.test.ts` shim, so both documented legs are the same
// suite and can never drift apart.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { forbiddenHostHits, installFetchThrower, loadForbiddenHosts } from "../tests/helpers/fetch-jail";
import { createServeFixture, type SearchPage, type ServeFixture } from "../tests/helpers/serve";

/** Frozen query set (decision #17): `{id, query, expected_row_ids[], note}`. */
export const GOLDEN_QUERIES_PATH = fileURLToPath(new URL("./golden-queries.json", import.meta.url));
/** Minimum frozen-query count the gate accepts (the brief's 25 job pairs). */
export const MIN_GOLDEN_QUERIES = 25;
/** Page size for every frozen query: one page has to hold the expectation. */
const PAGE_LIMIT = 100;
/** The jail probe's URL; it must be the ONLY fetch attempt the eval records. */
const JAIL_PROBE_URL = "https://example.test/golden-eval-jail-probe";

// --- eval bootstrap: the network is disabled before the frozen set is read ---
const jail = installFetchThrower();

export type GoldenQuery = {
  id: string;
  query: string;
  expected_row_ids: string[];
  note: string;
};

export class GoldenQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoldenQueryError";
  }
}

function text(value: unknown, field: string, index: number): string {
  if (typeof value !== "string" || !value.length) {
    throw new GoldenQueryError(`Golden query #${index} must carry a non-empty "${field}".`);
  }
  return value;
}

/**
 * Read + validate the frozen query set (never a partial read).
 *
 * A missing/short/empty-expectation entry is a hard error, not a skipped case:
 * the gate must not be able to pass vacuously (VAL-EVAL-009).
 */
export function loadGoldenQueries(path = GOLDEN_QUERIES_PATH): GoldenQuery[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new GoldenQueryError(`Golden query set not found: ${path}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new GoldenQueryError(
      `Golden query set is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    throw new GoldenQueryError("Golden query set must be a non-empty array.");
  }
  const queries = parsed.map((value, index): GoldenQuery => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new GoldenQueryError(`Golden query #${index} must be a JSON object.`);
    }
    const entry = value as Record<string, unknown>;
    const expected = entry.expected_row_ids;
    if (!Array.isArray(expected) || !expected.length) {
      throw new GoldenQueryError(
        `Golden query #${index} ("${String(entry.id ?? "")}") must pin at least one expected row id.`,
      );
    }
    return {
      id: text(entry.id, "id", index),
      query: text(entry.query, "query", index),
      expected_row_ids: expected.map((id, position) => text(id, `expected_row_ids[${position}]`, index)),
      note: typeof entry.note === "string" ? entry.note : "",
    };
  });
  const ids = new Set(queries.map((entry) => entry.id));
  if (ids.size !== queries.length) {
    throw new GoldenQueryError("Golden query ids must be unique.");
  }
  if (queries.length < MIN_GOLDEN_QUERIES) {
    throw new GoldenQueryError(
      `Golden query set holds ${queries.length} entries; the gate requires at least ${MIN_GOLDEN_QUERIES}.`,
    );
  }
  return queries;
}

/** One search request path: one page, closed rows included, optional facets. */
export function goldenSearchPath(query: string, extra = ""): string {
  return `/api/v1/search?q=${encodeURIComponent(query)}&limit=${PAGE_LIMIT}&status=all${extra}`;
}

export type BoardAccuracyCheck = {
  board_id: string;
  employer: string;
  /** Every row the board ships, pinned by id (`status=all` browse). */
  row_ids: string[];
  /** Frozen search values and the exact row set each one must return. */
  queries: Array<{ query: string; expected_row_ids: string[] }>;
};

/**
 * HARDCODED search-result accuracy for the two D2 fixture boards (VAL-EVAL-003).
 *
 * These values are written out here on purpose: they are the expected results
 * the frozen fixture boards must keep returning, so a tokenizer change, a
 * corpus edit or a query-path regression turns the gate red instead of silently
 * changing what "the fixtures return".
 */
export const FIXTURE_BOARD_ACCURACY: BoardAccuracyCheck[] = [
  {
    board_id: "aboutYou",
    employer: "About You",
    row_ids: [
      "job_corpus_aboutyou_0001",
      "job_corpus_aboutyou_0002",
      "job_corpus_aboutyou_0003",
      "job_corpus_aboutyou_0004",
      "job_corpus_aboutyou_0005",
    ],
    queries: [
      { query: "warehouse", expected_row_ids: ["job_corpus_aboutyou_0002"] },
      { query: "merchandiser", expected_row_ids: ["job_corpus_aboutyou_0004"] },
      { query: "retail associate", expected_row_ids: ["job_corpus_aboutyou_0001"] },
    ],
  },
  {
    board_id: "workday",
    employer: "Workday",
    row_ids: [
      "job_corpus_workday_0001",
      "job_corpus_workday_0002",
      "job_corpus_workday_0003",
      "job_corpus_workday_0004",
      "job_corpus_workday_0005",
      "job_corpus_workday_0006",
    ],
    queries: [
      { query: "payroll", expected_row_ids: ["job_corpus_workday_0001"] },
      { query: "security engineer", expected_row_ids: ["job_corpus_workday_0003"] },
      // The board's confirmed-closed row stays reachable through search.
      { query: "recruiter", expected_row_ids: ["job_corpus_workday_0006"] },
    ],
  },
];

const golden = loadGoldenQueries();

process.stdout.write(
  `# golden-retrieval eval: ${golden.length} frozen queries + ${FIXTURE_BOARD_ACCURACY.length} ` +
    `hardcoded fixture boards (${FIXTURE_BOARD_ACCURACY.map((board) => board.board_id).join(", ")}), ` +
    "offline under the fetch-thrower jail\n",
);

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

/** Run one search request through the real Worker handler (FTS5 MATCH path). */
async function search(query: string, extra = ""): Promise<SearchPage> {
  const path = goldenSearchPath(query, extra);
  const response = await fixture.call(path);
  assert.equal(response.status, 200, `expected 200 for ${path}, got ${response.status}`);
  return response.json<SearchPage>();
}

async function searchIds(query: string, extra = ""): Promise<string[]> {
  const page = await search(query, extra);
  return page.data.map((row) => String(row.id));
}

function sorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

test("eval jail: outbound fetch is blocked (network disabled)", async () => {
  await assert.rejects(
    () => fetch(JAIL_PROBE_URL),
    /fetch-thrower jail/,
    "the fetch-thrower must reject every outbound request",
  );
});

test("frozen set: every entry pins a non-empty expectation (>= 25 queries)", () => {
  assert.ok(
    golden.length >= MIN_GOLDEN_QUERIES,
    `expected at least ${MIN_GOLDEN_QUERIES} frozen queries, found ${golden.length}`,
  );
  for (const entry of golden) {
    assert.ok(entry.expected_row_ids.length > 0, `${entry.id} pins no expected rows`);
  }
  for (const board of FIXTURE_BOARD_ACCURACY) {
    assert.ok(board.row_ids.length > 0, `${board.board_id} pins no fixture rows`);
    for (const check of board.queries) {
      assert.ok(check.expected_row_ids.length > 0, `${board.board_id} "${check.query}" pins no rows`);
    }
  }
});

for (const entry of golden) {
  test(`golden ${entry.id}: q=${JSON.stringify(entry.query)} hits its frozen rows`, async () => {
    const ids = await searchIds(entry.query);
    const missing = entry.expected_row_ids.filter((id) => !ids.includes(id));
    assert.deepEqual(
      missing,
      [],
      `${entry.note} — expected rows missing from the ${ids.length}-row result: ${missing.join(", ")}`,
    );
  });
}

for (const board of FIXTURE_BOARD_ACCURACY) {
  test(`board ${board.board_id}: browse matches the hardcoded ${board.row_ids.length} fixture rows`, async () => {
    const ids = await searchIds("", `&board_id=${board.board_id}`);
    assert.deepEqual(
      sorted(ids),
      sorted(board.row_ids),
      `${board.employer} fixture board rows differ from the hardcoded expectation`,
    );
  });

  for (const check of board.queries) {
    test(`board ${board.board_id}: q=${JSON.stringify(check.query)} matches the hardcoded rows`, async () => {
      const ids = await searchIds(check.query, `&board_id=${board.board_id}`);
      assert.deepEqual(
        sorted(ids),
        sorted(check.expected_row_ids),
        `${board.employer} search accuracy for "${check.query}" differs from the hardcoded expectation`,
      );
    });
  }
}

test("retrieval path is the FTS index: description-only text is not searchable", async () => {
  // Every fixture description carries the word "benefits"; no title, summary or
  // location does. A hit here would mean retrieval left the FTS5 index
  // (title+summary+location) for the full row body.
  const ids = await searchIds("benefits");
  assert.deepEqual(ids, [], `description text leaked into the index: ${ids.join(", ")}`);
});

test("eval ran offline: the only fetch attempt was the jail probe", () => {
  assert.deepEqual(
    jail.calls,
    [JAIL_PROBE_URL],
    `unexpected outbound requests: ${jail.calls.join(", ")}`,
  );
  // The fixture jail's forbidden-host list is load-bearing, not decoration: the
  // fixture must list hosts, and nothing the eval recorded may target one.
  assert.ok(loadForbiddenHosts().hosts.length > 0, "the forbidden-host fixture lists no hosts");
  assert.deepEqual(
    forbiddenHostHits(jail.calls),
    [],
    `a forbidden host was targeted: ${forbiddenHostHits(jail.calls).join(", ")}`,
  );
});
