// Change-feed surface (`GET /api/v1/changes`): the ported cursor wire shape, the
// exclusive `(occurredAt, id)` walk across tied timestamps, the limit bounds, the
// malformed-cursor 400s, the 410 `checkpoint_expired` path and its documented
// recovery — VAL-READ-012…023.
//
// Every case runs the REAL Worker handler against the fixture-seeded miniflare
// D1 (the same state `scripts/seed-local-corpus.ts` writes into wrangler's local
// database), so the assertions compare the served feed with the same SQL the
// contract's `wrangler d1 execute` evidence uses.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  createServeFixture,
  FIXTURE_SECOND_CYCLE_TIME,
  FIXTURE_SECOND_RUN_KEY,
  type SearchPage,
  type ServeCall,
  type ServeFixture,
} from "./helpers/serve";

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

type ChangeRow = {
  id: string;
  occurred_at: string;
  kind: string;
  job_id: string;
  title: string;
  description: string;
  source_url: string;
};

type ChangesPage = {
  data: ChangeRow[];
  page: { next_cursor: string | null; total: number; generated_at: string };
  schema_version: string;
};

type ErrorBody = { error: { code: string; message: string }; schema_version: string };

const CHANGE_KINDS = ["job_opened", "job_closed", "job_updated"];
const PORTED_EXPIRED_MESSAGE =
  "This checkpoint predates the retained change history. Run a fresh jobs query and restart from its generated_at.";

/** The DB's own (occurred_at, id) order — the feed must reproduce it exactly. */
async function dbOrder(): Promise<Array<{ id: string; occurredAt: string }>> {
  return fixture.driver.query<{ id: string; occurredAt: string }>(
    "SELECT id, occurred_at AS occurredAt FROM changes ORDER BY occurred_at ASC, id ASC",
  );
}

async function changesPage(path: string): Promise<{ call: ServeCall; body: ChangesPage }> {
  const call = await fixture.call(path);
  return { call, body: call.json<ChangesPage>() };
}

/** Walk the whole feed with `limit`, returning the ids in walk order. */
async function walk(limit = 2): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const query = `limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`;
    const { call, body } = await changesPage(`/api/v1/changes?${query}`);
    assert.equal(call.status, 200, `walk page ${pages + 1} answered ${call.status}`);
    for (const row of body.data) ids.push(row.id);
    pages += 1;
    cursor = body.page.next_cursor;
    if (!cursor) break;
    assert.ok(pages < 200, "the walk did not terminate");
  }
  return { ids, pages };
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

test("VAL-READ-012 the feed head equals the DB's (occurred_at, id) order", async () => {
  const { call, body } = await changesPage("/api/v1/changes?limit=3");
  assert.equal(call.status, 200);
  const db = (await dbOrder()).slice(0, 3);
  assert.deepEqual(
    body.data.map((row) => ({ t: row.occurred_at, i: row.id })),
    db.map((row) => ({ t: row.occurredAt, i: row.id })),
  );
  assert.equal(body.schema_version, "gji.v1");
});

test("VAL-READ-020 the feed carries the decided kind enum and every event names its job", async () => {
  const { body } = await changesPage("/api/v1/changes?limit=100");
  assert.ok(body.data.length >= 3);
  for (const row of body.data) {
    assert.ok(CHANGE_KINDS.includes(row.kind), `unknown kind ${row.kind}`);
    assert.ok(row.job_id.length > 0, `event ${row.id} carries no job_id`);
    assert.ok(row.occurred_at.length > 0);
  }
  // The fixture lifecycle exercises open + close + update.
  assert.deepEqual(
    [...new Set(body.data.map((row) => row.kind))].sort(),
    [...CHANGE_KINDS].sort(),
    "the fixture lifecycle must produce all three kinds",
  );
  // Each referenced job exists (the mapping is `entity_id` -> `job_id`).
  const jobIds = [...new Set(body.data.map((row) => row.job_id))];
  const placeholders = jobIds.map(() => "?").join(", ");
  const known = await fixture.driver.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM jobs WHERE id IN (${placeholders})`,
    jobIds,
  );
  assert.equal(known[0]?.n, jobIds.length, "an event references an unknown job id");
  // The API serves the mapped fields, never the raw DB column names.
  const serialized = JSON.stringify(body.data);
  assert.ok(!serialized.includes("change_type") && !serialized.includes("entity_id"));
});

test("VAL-READ-013 the cursor is v1.<base64url({t,i})> and equals the page tail", async () => {
  const { body } = await changesPage("/api/v1/changes?limit=1");
  const cursor = body.page.next_cursor;
  assert.ok(cursor, "a non-empty feed must offer a next cursor");
  assert.match(cursor, /^v1\.[A-Za-z0-9_-]+$/);
  const decoded = JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8")) as {
    t: unknown;
    i: unknown;
  };
  assert.equal(typeof decoded.t, "string");
  assert.equal(typeof decoded.i, "string");
  const tail = body.data.at(-1) as ChangeRow;
  assert.deepEqual({ t: decoded.t, i: decoded.i }, { t: tail.occurred_at, i: tail.id });
});

test("VAL-READ-014/015 the exclusive walk has no duplicate, no gap and every row exactly once", async () => {
  const tied = await fixture.driver.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (SELECT occurred_at FROM changes GROUP BY occurred_at HAVING COUNT(*) > 1)`,
  );
  assert.ok((tied[0]?.n ?? 0) >= 1, "the fixture must contain a tied occurred_at group");

  const walked = await walk(2);
  assert.equal(new Set(walked.ids).size, walked.ids.length, "the walk repeated a row");
  const db = await dbOrder();
  assert.deepEqual(walked.ids, db.map((row) => row.id), "walk order diverges from the DB order");

  const { body } = await changesPage("/api/v1/changes?limit=2");
  assert.equal(body.page.total, db.length, "page.total must be the whole feed's row count");
});

test("VAL-READ-016 limit handling: bounds, repeats and cursor/after exclusivity", async () => {
  const total = (await dbOrder()).length;
  assert.ok(total >= 3, "the fixture feed must hold events");
  for (const [query, expected] of [
    ["limit=1", 1],
    ["limit=2", 2],
    ["limit=100", total],
  ] as const) {
    const { call, body } = await changesPage(`/api/v1/changes?${query}`);
    assert.equal(call.status, 200, query);
    assert.equal(body.data.length, Math.min(expected, total), query);
  }
  for (const query of [
    "limit=abc",
    "limit=0",
    "limit=101",
    "limit=1&limit=2",
    "unknown=1",
    "cursor=v1.x&after=2020-01-01T00:00:00Z",
    "cursor=",
    "after=",
    "after=not-a-timestamp",
  ]) {
    const call = await fixture.call(`/api/v1/changes?${query}`);
    assert.equal(call.status, 400, `${query} answered ${call.status}`);
  }
  // The default limit is the ported 100: one page serves the whole feed.
  const { body } = await changesPage("/api/v1/changes");
  assert.equal(body.data.length, total);
  assert.equal(body.page.next_cursor, null);
});

test("VAL-READ-017 malformed cursors answer 400 invalid_change_cursor (never 200, never 5xx)", async () => {
  const malformed = [
    "garbage",
    "v1.!!!",
    `v2.${base64url({ t: "2026-09-20T09:59:58.000Z", i: "" })}`,
    `v1.${base64url({ x: 1 })}`,
    `v1.${base64url({ t: 1, i: "a" })}`,
    `v1.${base64url({ t: "2026-09-20T09:59:58.000Z", i: 1 })}`,
    `v1.${base64url({ t: "not-a-date", i: "a" })}`,
    `v1.${base64url({ t: "2026-09-20T09:59:58.000Z" })}`,
  ];
  for (const cursor of malformed) {
    const call = await fixture.call(`/api/v1/changes?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(call.status, 400, `${cursor} answered ${call.status}`);
    const body = call.json<ErrorBody>();
    assert.equal(body.error.code, "invalid_change_cursor", cursor);
    assert.equal(body.error.message, "Invalid change cursor.", cursor);
    assert.equal(body.schema_version, "gji.v1");
  }
});

test("VAL-READ-018 an expired checkpoint answers 410 with the exact full ported message", async () => {
  const expired = `v1.${base64url({ t: "1970-01-01T00:00:00Z", i: "" })}`;
  const call = await fixture.call(`/api/v1/changes?cursor=${encodeURIComponent(expired)}`);
  assert.equal(call.status, 410);
  const body = call.json<ErrorBody>();
  assert.equal(body.error.code, "checkpoint_expired");
  assert.equal(body.error.message, PORTED_EXPIRED_MESSAGE);
  assert.equal(body.schema_version, "gji.v1");
  assert.ok(!("data" in (body as unknown as Record<string, unknown>)));

  // A checkpoint exactly AT the retention floor is still valid (ported rule).
  const [floor] = await fixture.driver.query<{ value: string }>(
    "SELECT MIN(occurred_at) AS value FROM changes",
  );
  const atFloor = `v1.${base64url({ t: floor.value, i: "" })}`;
  const valid = await fixture.call(`/api/v1/changes?cursor=${encodeURIComponent(atFloor)}`);
  assert.equal(valid.status, 200);
});

test("VAL-READ-019/021 recovery: after=<generated_at> restarts inclusively and new_since agrees", async () => {
  // A fresh jobs query supplies the checkpoint (decision #4's documented flow).
  const search = await fixture.call("/api/v1/search?q=nurse&limit=1");
  const generatedAt = search.json<SearchPage>().page.generated_at;
  assert.ok(generatedAt.length > 0);

  // The next cycle opens one genuinely new identity and re-closes nothing.
  await fixture.runCycle({ runKey: FIXTURE_SECOND_RUN_KEY, at: FIXTURE_SECOND_CYCLE_TIME });

  // Walk from the checkpoint: inclusive at the exact timestamp, no 410, and at
  // least one event produced after the watermark.
  const recovered: ChangeRow[] = [];
  let cursor: string | null = null;
  let pages = 0;
  for (;;) {
    const query = cursor
      ? `limit=100&cursor=${cursor}`
      : `limit=100&after=${encodeURIComponent(generatedAt)}`;
    const { call, body } = await changesPage(`/api/v1/changes?${query}`);
    assert.equal(call.status, 200, "the recovery walk must not answer 410");
    recovered.push(...body.data);
    pages += 1;
    cursor = body.page.next_cursor;
    if (!cursor) break;
    assert.ok(pages < 50, "the recovery walk did not terminate");
  }
  assert.ok(
    recovered.some((row) => row.occurred_at >= generatedAt),
    "no event at/after the watermark was surfaced",
  );

  // The new_since window over the same watermark equals the post-watermark
  // `job_opened` set — opens only, and untouched jobs do not appear.
  const newSince = await fixture.call("/api/v1/search?new_since=" + encodeURIComponent(generatedAt) + "&limit=100");
  const newIds = newSince.json<SearchPage>().data.map((row) => String(row.id)).sort();
  const opened = [
    ...new Set(
      recovered
        .filter((row) => row.occurred_at >= generatedAt && row.kind === "job_opened")
        .map((row) => row.job_id),
    ),
  ].sort();
  assert.ok(newIds.length >= 1, "the second cycle must open at least one new identity");
  assert.deepEqual(newIds, opened);
});

test("VAL-READ-022 unknown query parameters answer 400 (alone and appended)", async () => {
  for (const param of ["foo", "sort", "page", "offset", "api_key", "kinds", "since", "CURSOR"]) {
    const alone = await fixture.call(`/api/v1/changes?${param}=1`);
    assert.equal(alone.status, 400, `${param} alone`);
    assert.equal(alone.json<ErrorBody>().error.code, "unknown_parameter", param);
    const appended = await fixture.call(`/api/v1/changes?cursor=garbage&${param}=2`);
    assert.equal(appended.status, 400, `${param} appended`);
  }
});

test("VAL-READ-023 ETag/304 round trip, including a cursor page", async () => {
  const first = await fixture.call("/api/v1/changes?limit=2");
  const etag = first.headers.get("etag") as string;
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const conditional = await fixture.call("/api/v1/changes?limit=2", {
    headers: { "if-none-match": etag },
  });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, "");
  assert.equal(conditional.headers.get("etag"), etag);

  const cursor = first.json<ChangesPage>().page.next_cursor as string;
  const pageTwo = await fixture.call(`/api/v1/changes?limit=2&cursor=${cursor}`);
  const pageTwoTag = pageTwo.headers.get("etag") as string;
  assert.notEqual(pageTwoTag, etag, "different pages must not share a validator");
  const pageTwoConditional = await fixture.call(`/api/v1/changes?limit=2&cursor=${cursor}`, {
    headers: { "if-none-match": pageTwoTag },
  });
  assert.equal(pageTwoConditional.status, 304);

  const head = await fixture.call("/api/v1/changes?limit=2", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers.get("etag"), etag);
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const call = await fixture.call("/api/v1/changes?limit=2", { method });
    assert.equal(call.status, 405, method);
    assert.equal(call.headers.get("allow"), "GET, HEAD");
    assert.equal(call.json<ErrorBody>().error.code, "method_not_allowed");
  }
});

// Deliberately last: this case prunes the retained history of the SHARED fixture
// database (the contract's own expiry evidence), so nothing after it may assume
// the pruned rows still exist.
test("VAL-READ-018 (expiry by pruning) a head cursor older than the retained floor answers 410", async () => {
  const first = await fixture.call("/api/v1/changes?limit=1");
  const cursor = first.json<ChangesPage>().page.next_cursor as string;
  const tail = first.json<ChangesPage>().data[0] as ChangeRow;
  await fixture.driver.run("DELETE FROM changes WHERE occurred_at <= ?", [tail.occurred_at]);
  const call = await fixture.call(`/api/v1/changes?cursor=${encodeURIComponent(cursor)}`);
  assert.equal(call.status, 410);
  const body = call.json<ErrorBody>();
  assert.equal(body.error.code, "checkpoint_expired");
  assert.equal(body.error.message, PORTED_EXPIRED_MESSAGE);
});
