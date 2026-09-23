// Pagination, representations and detail parity — VAL-API-019…031.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, idsOf, type SearchPage, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

/** Broad term with >100 fixture matches (corpus summaries + lifecycle rows). */
const BROAD = "posting";

async function search(query: string): Promise<SearchPage> {
  const response = await fixture.call(`/api/v1/search${query}`);
  assert.equal(response.status, 200, `expected 200 for ${query}, got ${response.status}`);
  return response.json<SearchPage>();
}

test("VAL-API-019 default page size is 20 with a resumable cursor", async () => {
  const page = await search(`?q=${BROAD}`);
  assert.equal(page.data.length, 20);
  assert.equal(typeof page.page.next_cursor, "string");
  assert.ok(page.page.total > 20);
});

test("VAL-API-020 limit semantics: exact sizes, invalid limits are 400", async () => {
  const five = await search(`?q=${BROAD}&limit=5`);
  assert.equal(five.data.length, 5);
  const hundred = await search(`?q=${BROAD}&limit=100`);
  assert.equal(hundred.data.length, 100);
  for (const value of ["101", "10000", "0", "-1", "abc", "5.5", ""]) {
    const response = await fixture.call(`/api/v1/search?q=${BROAD}&limit=${value}`);
    assert.equal(response.status, 400, `limit=${value}`);
  }
});

test("VAL-API-021 cursor loop: complete coverage, no duplicates, no gaps", async () => {
  const collected: string[] = [];
  let cursor: string | null = null;
  let guard = 0;
  do {
    const query: string = `?q=${BROAD}&limit=20${cursor ? `&cursor=${cursor}` : ""}`;
    const page: SearchPage = await search(query);
    collected.push(...idsOf(page));
    cursor = page.page.next_cursor;
    guard += 1;
    assert.ok(guard < 40, "pagination did not terminate");
  } while (cursor);
  const unique = new Set(collected);
  assert.equal(unique.size, collected.length, "duplicate rows across pages");
  const single = await search(`?q=${BROAD}&limit=1`);
  assert.equal(unique.size, single.page.total, "loop total differs from page.total");
});

test("VAL-API-022 cursor shape v2.jobs.N is issued and accepted", async () => {
  const first = await search(`?q=${BROAD}&limit=20`);
  const cursor = first.page.next_cursor;
  assert.ok(cursor && /^v2\.jobs\.[0-9]+$/.test(cursor), `cursor shape: ${cursor}`);
  const second = await search(`?q=${BROAD}&limit=20&cursor=${cursor}`);
  const firstIds = new Set(idsOf(first));
  for (const id of idsOf(second)) assert.ok(!firstIds.has(id), `page 2 repeated ${id}`);
  assert.equal(second.data.length, 20);
});

test("VAL-API-023 exhausted cursor answers 200 with an empty page", async () => {
  const response = await fixture.call(`/api/v1/search?q=${BROAD}&cursor=v2.jobs.100000`);
  assert.equal(response.status, 200);
  const page = response.json<SearchPage>();
  assert.equal(page.data.length, 0);
  assert.equal(page.page.next_cursor, null);
});

test("VAL-API-024 reused cursor is idempotent on unchanged data", async () => {
  const first = await search(`?q=${BROAD}&limit=20`);
  const cursor = first.page.next_cursor as string;
  const a = await search(`?q=${BROAD}&limit=20&cursor=${cursor}`);
  const b = await search(`?q=${BROAD}&limit=20&cursor=${cursor}`);
  assert.deepEqual(idsOf(a), idsOf(b));
});

test("VAL-API-025 invalid cursors are 400 and never restart at page 1", async () => {
  for (const cursor of ["garbage", "v1.jobs.3", "v2.jobs.abc", "v2.jobs.-1", "v2.jobs.1;DROP TABLE jobs"]) {
    const response = await fixture.call(
      `/api/v1/search?q=${BROAD}&cursor=${encodeURIComponent(cursor)}`,
    );
    assert.equal(response.status, 400, cursor);
    assert.doesNotMatch(response.body, /SQLITE|fts5/i, cursor);
    assert.equal(response.json<{ error: { code: string } }>().error.code, "invalid_cursor");
  }
});

test("VAL-API-026 pagination respects the active query and facets", async () => {
  const filter = "q=nurse&sector=Healthcare&status=all";
  const single = await search(`?${filter}&limit=1`);
  const seen: string[] = [];
  let cursor: string | null = null;
  let guard = 0;
  do {
    const page: SearchPage = await search(`?${filter}&limit=5${cursor ? `&cursor=${cursor}` : ""}`);
    for (const row of page.data) {
      assert.equal(row.sector, "Healthcare");
      assert.ok(row.status === "open" || row.status === "closed", `status ${row.status}`);
      assert.ok(`${row.title} ${row.summary}`.toLowerCase().includes("nurs"));
    }
    seen.push(...idsOf(page));
    cursor = page.page.next_cursor;
    guard += 1;
    assert.ok(guard < 40, "pagination did not terminate");
  } while (cursor);
  assert.equal(new Set(seen).size, single.page.total);
});

test("VAL-API-027 compact default: summary <= 220 with an ellipsis tail, no description", async () => {
  const page = await search(`?q=${BROAD}&limit=20`);
  assert.ok(page.data.length >= 1);
  for (const row of page.data) {
    assert.ok(String(row.summary).length <= 220, `summary too long on ${row.id}`);
    assert.equal(row.description, undefined, `description leaked on ${row.id}`);
  }
  assert.ok(
    page.data.some((row) => String(row.summary).endsWith("…")),
    "no truncated summary on the page",
  );
});

test("VAL-API-028 fields=full returns full summary and full description", async () => {
  const page = await search(`?q=${BROAD}&fields=full&limit=20`);
  assert.ok(page.data.length >= 1);
  for (const row of page.data) {
    assert.ok(String(row.description ?? "").length > 0, `missing description on ${row.id}`);
  }
  assert.ok(page.data.some((row) => String(row.description).length > 220));
  assert.ok(page.data.some((row) => String(row.summary).length > 220));
});

test("VAL-API-029 fields=full changes the payload, not the result set", async () => {
  const compact = await search(`?q=${BROAD}&limit=20`);
  const full = await search(`?q=${BROAD}&limit=20&fields=full`);
  assert.deepEqual(idsOf(compact), idsOf(full));
  for (const value of ["bogus", "compact"]) {
    const response = await fixture.call(`/api/v1/search?q=nurse&fields=${value}`);
    assert.equal(response.status, 400, value);
  }
});

test("VAL-API-030 stable row ids resolve at the detail endpoint", async () => {
  const ids: string[] = [];
  for (const query of ["?q=nurse", "?q=welder", "?q=teacher", `?q=${BROAD}&fields=full`]) {
    const page = await search(`${query}&limit=3`);
    ids.push(...idsOf(page).slice(0, 3));
  }
  assert.ok(ids.length >= 3);
  for (const id of ids) {
    const detail = await fixture.call(`/api/v1/jobs/${id}`);
    assert.equal(detail.status, 200, id);
    assert.equal(detail.json<{ data: { id: string } }>().data.id, id);
  }
  // The same identity shows up in another query for the same rows (ids are
  // query-independent, not minted per request).
  const stemmed = await search("?q=nursing&limit=100&status=all");
  for (const id of idsOf(await search("?q=nurse&limit=3&status=all"))) {
    assert.ok(idsOf(stemmed).includes(id), `${id} missing from the stemmed query`);
  }
});

test("VAL-API-031 provenance, freshness and geography match the detail endpoint", async () => {
  const page = await search("?q=nurse&limit=5");
  assert.ok(page.data.length >= 1);
  const fields = [
    "provider",
    "board_id",
    "canonical_url",
    "evidence_url",
    "parser_version",
    "snapshot_run_id",
    "last_verified_at",
    "geography_status",
  ];
  for (const row of page.data) {
    const detail = await fixture.call(`/api/v1/jobs/${row.id}`);
    const data = detail.json<{ data: Record<string, unknown> }>().data;
    for (const field of fields) {
      assert.ok(
        typeof row[field] === "string" && String(row[field]).length > 0,
        `${field} empty on search row ${row.id}`,
      );
      assert.equal(row[field], data[field], `${field} differs for ${row.id}`);
    }
  }
});
