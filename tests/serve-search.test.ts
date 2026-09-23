// Search semantics through the real Worker handler on a fixture-seeded D1:
// keyword/FTS behavior (porter stemming, booleans, phrases, prefixes, hostile
// syntax, browse), the facet filters and their intersections, `status` over
// retained closed rows, and `new_since` — VAL-API-001…018.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, type SearchPage, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

async function search(query: string): Promise<SearchPage> {
  const response = await fixture.call(`/api/v1/search${query}`);
  assert.equal(response.status, 200, `expected 200 for ${query}, got ${response.status}`);
  return response.json<SearchPage>();
}

test("VAL-API-001 keyword search returns matching rows", async () => {
  const page = await search("?q=nurse");
  assert.ok(page.data.length >= 1);
  for (const row of page.data) {
    const haystack = `${row.title} ${row.summary} ${row.location}`.toLowerCase();
    // porter stemming: "nurse" also retrieves "nursing"/"nurses" rows.
    assert.ok(haystack.includes("nurs"), `row ${row.id} does not match "nurse"`);
  }
});

test("VAL-API-002 porter stemming: nursing hits nurse rows", async () => {
  const page = await search("?q=nursing");
  assert.ok(page.data.length >= 1);
  assert.ok(
    page.data.some((row) => String(row.title).toLowerCase().includes("nurse")),
    "no row title contains nurse",
  );
});

test("VAL-API-003 match scope covers location-only and summary-only terms", async () => {
  const byLocation = await search("?q=Denver");
  assert.ok(byLocation.data.length >= 1);
  assert.ok(
    byLocation.data.some(
      (row) =>
        String(row.location).toLowerCase().includes("denver") &&
        !`${row.title} ${row.summary}`.toLowerCase().includes("denver"),
    ),
    "no location-only hit",
  );
  const bySummary = await search("?q=fixture");
  assert.ok(bySummary.data.length >= 1);
  assert.ok(
    bySummary.data.some((row) => String(row.summary).toLowerCase().includes("fixture")),
    "no summary-only hit",
  );
});

test("VAL-API-004 non-tech titles are searchable", async () => {
  const archetypes: Array<[string, string]> = [
    ["nurse", "nurse"],
    ["welder", "weld"],
    ["teacher", "teacher"],
    ["sous chef", "sous chef"],
    ["forklift", "forklift"],
    ["retail associate", "retail associate"],
  ];
  for (const [query, expected] of archetypes) {
    const page = await search(`?q=${encodeURIComponent(query)}`);
    assert.ok(page.data.length >= 1, `no hits for ${query}`);
    assert.ok(
      page.data.some((row) => String(row.title).toLowerCase().includes(expected)),
      `no title contains "${expected}" for ${query}`,
    );
  }
});

test("VAL-API-005 boolean forms: OR unions, AND intersects, NOT excludes", async () => {
  const nurses = await search("?q=nurse&limit=100&status=all");
  const welders = await search("?q=welder&limit=100&status=all");
  const union = await search("?q=nurse%20OR%20welder&limit=100&status=all");
  const unionIds = new Set(union.data.map((row) => row.id));
  for (const row of [...nurses.data, ...welders.data]) {
    assert.ok(unionIds.has(row.id), `union misses ${row.id}`);
  }
  assert.ok(union.page.total >= nurses.page.total && union.page.total >= welders.page.total);

  const intersection = await search("?q=nurse%20AND%20denver&limit=100&status=all");
  assert.ok(intersection.data.length >= 1);
  for (const row of intersection.data) {
    const haystack = `${row.title} ${row.summary} ${row.location}`.toLowerCase();
    assert.ok(haystack.includes("nurse") && haystack.includes("denver"));
  }

  const excluded = await search("?q=nurse%20NOT%20denver&limit=100&status=all");
  for (const row of excluded.data) {
    const haystack = `${row.title} ${row.summary} ${row.location}`.toLowerCase();
    assert.ok(!haystack.includes("denver"), `row ${row.id} should have been excluded`);
  }
});

test("VAL-API-006 quoted phrase form matches the contiguous phrase", async () => {
  const page = await search(`?q=${encodeURIComponent('"registered nurse"')}`);
  assert.ok(page.data.length >= 1);
  assert.ok(
    page.data.some((row) => String(row.title).toLowerCase().includes("registered nurse")),
    "no row carries the contiguous phrase",
  );
});

test("VAL-API-007 prefix form matches token prefixes", async () => {
  const nurses = await search("?q=nurse&limit=100&status=all");
  const prefixed = await search("?q=nurs*&limit=100&status=all");
  const prefixedIds = new Set(prefixed.data.map((row) => row.id));
  assert.ok(prefixed.page.total >= nurses.page.total);
  for (const row of nurses.data) assert.ok(prefixedIds.has(row.id), `prefix misses ${row.id}`);
  const welders = await search("?q=weld*");
  assert.ok(welders.data.length >= 1);
  assert.ok(welders.data.some((row) => String(row.title).toLowerCase().includes("weld")));
});

test("VAL-API-008 malformed FTS syntax is literalized: 200, no leak", async () => {
  const hostile = ["AND", "(", '"unterminated', "NEAR(", "^", "a OR OR B", "-", "*", "((()))"];
  for (const query of hostile) {
    const response = await fixture.call(`/api/v1/search?q=${encodeURIComponent(query)}`);
    assert.equal(response.status, 200, `status for ${query}`);
    assert.doesNotMatch(response.body, /fts5|SQLITE/i, `leak for ${query}`);
    const page = response.json<SearchPage>();
    assert.ok(Array.isArray(page.data), `no data array for ${query}`);
  }
});

test("VAL-API-009 empty query browses; oversized query is a 400", async () => {
  for (const path of [
    "/api/v1/search?q=",
    "/api/v1/search?q=%20",
    "/api/v1/search?q=%09%0a",
    "/api/v1/search",
  ]) {
    const response = await fixture.call(path);
    assert.equal(response.status, 200, path);
    const page = response.json<SearchPage>();
    assert.ok(Array.isArray(page.data) && page.data.length >= 1);
    assert.equal(page.schema_version, "gji.v1");
  }
  const oversized = "n".repeat(560);
  const response = await fixture.call(`/api/v1/search?q=${oversized}`);
  assert.equal(response.status, 400);
  assert.equal(response.json<{ error: { code: string } }>().error.code, "invalid_q");
});

test("VAL-API-010 no-hit query returns a well-formed empty result", async () => {
  const empty = await search("?q=zzzznonexistentterm9");
  assert.equal(empty.data.length, 0);
  const hit = await search("?q=nurse");
  assert.deepEqual(Object.keys(empty).sort(), Object.keys(hit).sort());
  assert.deepEqual(Object.keys(empty.page).sort(), Object.keys(hit.page).sort());
  assert.equal(empty.page.next_cursor, null);
  assert.equal(empty.page.total, 0);
});

test("VAL-API-011 each facet alone narrows correctly", async () => {
  const cases: Array<[string, (row: Record<string, unknown>) => boolean]> = [
    ["role_family=clinical", (row) => row.role_family === "clinical"],
    ["sector=Healthcare", (row) => row.sector === "Healthcare"],
    ["remote_status=Remote", (row) => row.remote_status === "Remote"],
    ["employment_type=Full-time", (row) => row.employment_type === "Full-time"],
    ["provider=greenhouse", (row) => row.provider === "greenhouse"],
    ["board_id=corpus-health", (row) => row.board_id === "corpus-health"],
    ["location=denver", (row) => String(row.location).toLowerCase().includes("denver")],
  ];
  for (const [query, predicate] of cases) {
    const page = await search(`?${query}&limit=100&status=all`);
    assert.ok(page.data.length >= 1, `no rows for ${query}`);
    for (const row of page.data) assert.ok(predicate(row), `${query} leaked row ${row.id}`);
  }
});

test("VAL-API-012 status over retained closed rows; default open", async () => {
  const byDefault = await search("?limit=100");
  assert.ok(byDefault.data.length >= 1);
  for (const row of byDefault.data) {
    assert.equal(row.status, "open");
    assert.equal(row.closed_at, null);
  }
  const open = await search("?status=open&limit=100");
  for (const row of open.data) assert.equal(row.status, "open");
  const closed = await search("?status=closed&limit=100");
  assert.ok(closed.data.length >= 1);
  for (const row of closed.data) {
    assert.equal(row.status, "closed");
    assert.ok(String(row.closed_at ?? "").length > 0);
  }
  const all = await search("?status=all&limit=100");
  assert.ok(all.data.some((row) => row.status === "closed"));
  assert.ok(all.data.some((row) => row.status === "open"));
});

test("VAL-API-013 new_since filters first_seen_at strictly greater", async () => {
  const t1 = await search("?new_since=2000-01-01T00:00:00Z&limit=100&status=all");
  const t2 = await search("?new_since=2020-01-01T00:00:00Z&limit=100&status=all");
  const t1Ids = new Set(t1.data.map((row) => row.id));
  for (const row of t2.data) assert.ok(t1Ids.has(row.id), `T2 is not a subset at ${row.id}`);
  assert.ok(t2.data.length >= 1);
  const future = await search("?new_since=2100-01-01T00:00:00Z&status=all");
  assert.equal(future.data.length, 0);
  for (const row of t2.data) {
    assert.ok(String(row.first_seen_at) > "2020-01-01T00:00:00Z");
  }
});

test("VAL-API-014 facet + q combination is an intersection", async () => {
  const combined = await search("?q=nurse&sector=Healthcare&status=all&limit=100");
  assert.ok(combined.data.length >= 1);
  for (const row of combined.data) {
    assert.equal(row.sector, "Healthcare");
    assert.ok(`${row.title} ${row.summary}`.toLowerCase().includes("nurs"));
  }
  const tripled = await search("?q=nurse&sector=Healthcare&role_family=clinical&status=all&limit=100");
  for (const row of tripled.data) {
    assert.equal(row.sector, "Healthcare");
    assert.equal(row.role_family, "clinical");
  }
});

test("VAL-API-015 multi-facet combinations without q", async () => {
  const page = await search("?sector=Food%20%26%20Commerce&provider=workable&status=open&limit=100");
  assert.ok(page.data.length >= 1);
  for (const row of page.data) {
    assert.equal(row.sector, "Food & Commerce");
    assert.equal(row.provider, "workable");
    assert.equal(row.status, "open");
  }
  const single = await search("?sector=Food%20%26%20Commerce&status=open&limit=100");
  assert.ok(single.page.total >= page.page.total);
});

test("VAL-API-016 invalid facet values answer 400 with the error envelope", async () => {
  const invalid = [
    "status=maybe",
    "role_family=astronaut",
    "new_since=not-a-date",
    "new_since=yesterday",
    "sector=astronaut",
    "remote_status=astronaut",
    "employment_type=astronaut",
    "provider=astronaut",
    "board_id=not%20a%20board",
    "limit=abc",
    "limit=101",
    "limit=0",
    "limit=-1",
    "fields=bogus",
  ];
  for (const query of invalid) {
    const response = await fixture.call(`/api/v1/search?${query}`);
    assert.equal(response.status, 400, query);
    const body = response.json<{ error: { code: string; message: string }; schema_version: string }>();
    assert.ok(body.error.code.length > 0, query);
    assert.equal(body.schema_version, "gji.v1", query);
    assert.doesNotMatch(response.body, /fts5|SQLITE/i, query);
  }
});

test("VAL-API-017 closed rows stay discoverable by facets and by detail id", async () => {
  const closed = await search("?board_id=corpus-health&status=closed&limit=100");
  assert.ok(closed.data.length >= 1);
  const row = closed.data[0]!;
  assert.equal(row.status, "closed");
  const open = await search("?board_id=corpus-health&status=open&limit=100");
  assert.ok(!open.data.some((candidate) => candidate.id === row.id));
  const all = await search("?board_id=corpus-health&status=all&limit=100");
  assert.ok(all.data.some((candidate) => candidate.id === row.id));
  const detail = await fixture.call(`/api/v1/jobs/${row.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json<{ data: { id: string } }>().data.id, row.id);
});

test("VAL-API-018 facet values on returned rows match the detail endpoint", async () => {
  const page = await search("?sector=Healthcare&status=all&limit=20");
  assert.ok(page.data.length >= 1);
  for (const row of page.data) {
    const detail = await fixture.call(`/api/v1/jobs/${row.id}`);
    assert.equal(detail.status, 200);
    const data = detail.json<{ data: Record<string, unknown> }>().data;
    assert.equal(data.sector, row.sector, `sector for ${row.id}`);
    assert.equal(data.status, row.status, `status for ${row.id}`);
    assert.equal(data.role_family, row.role_family, `role_family for ${row.id}`);
    assert.equal(data.remote_status, row.remote_status, `remote_status for ${row.id}`);
    assert.equal(data.employment_type, row.employment_type, `employment_type for ${row.id}`);
  }
});
