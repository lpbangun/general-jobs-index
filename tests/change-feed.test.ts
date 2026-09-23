import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ChangeFeedDatabase,
  decodeChangeCursor,
  encodeChangeCursor,
  parseChangeFeedParams,
  readChangeFeed,
} from "../src/lib/change-feed";
import { ChangeFeedError } from "../src/lib/change-feed-contract";
import type { ChangeEvent } from "../src/lib/types";

const event = (
  id: string,
  occurredAt: string,
  changeType = "opened",
  entityId = "job-1"
): ChangeEvent => ({
  id,
  entityType: "job",
  entityId,
  changeType,
  title: "Registered Nurse",
  description: "Provide patient care.",
  occurredAt,
  sourceUrl: "https://acme.example/careers/req-1",
});

class FakeChanges implements ChangeFeedDatabase {
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];

  constructor(private readonly rows: ChangeEvent[]) {}

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
    this.queries.push({ sql, params });
    if (/MIN\(/.test(sql)) {
      const values = this.rows.map((row) => row.occurredAt).sort();
      return [{ value: values.length ? values[0] : null }] as T[];
    }
    const sorted = [...this.rows].sort((left, right) =>
      left.occurredAt === right.occurredAt
        ? left.id < right.id
          ? -1
          : left.id > right.id
            ? 1
            : 0
        : left.occurredAt < right.occurredAt
          ? -1
          : 1
    );
    if (sql.includes("WHERE occurred_at >")) {
      const [occurredAt, , id, limit] = params as [string, string, string, number];
      return sorted
        .filter((row) => row.occurredAt > occurredAt || (row.occurredAt === occurredAt && row.id > id))
        .slice(0, limit) as T[];
    }
    const [limit] = params as [number];
    return sorted.slice(0, limit) as T[];
  }
}

test("change cursors round-trip and reject malformed values", () => {
  const checkpoint = { occurredAt: "2026-09-01T12:00:00.000Z", id: "row-7" };
  const encoded = encodeChangeCursor(checkpoint);
  assert.match(encoded, /^v1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeChangeCursor(encoded), checkpoint);
  assert.throws(() => decodeChangeCursor("v2.abc"), ChangeFeedError);
  assert.throws(() => decodeChangeCursor("v1.!!!!"), ChangeFeedError);
  assert.throws(() => decodeChangeCursor("v1." + btoa('{"t":"nope","i":"x"}')), ChangeFeedError);
  assert.throws(() => decodeChangeCursor("v1." + btoa('{"t":"2026-01-01T00:00:00.000Z"}')), ChangeFeedError);
});

test("change feed parameters are validated exactly like the ported contract", () => {
  const params = (query: string) => new URLSearchParams(query);
  assert.deepEqual(parseChangeFeedParams(params("")), {
    limit: 100,
    cursorValue: null,
    checkpoint: null,
  });
  assert.deepEqual(parseChangeFeedParams(params("limit=1")).limit, 1);
  assert.deepEqual(parseChangeFeedParams(params("limit=100")).limit, 100);
  for (const query of ["limit=0", "limit=101", "limit=abc", "limit=-1"]) {
    assert.throws(() => parseChangeFeedParams(params(query)), (error: unknown) => {
      assert.ok(error instanceof ChangeFeedError);
      assert.equal(error.message, "limit must be between 1 and 100.");
      return true;
    });
  }
  assert.throws(() => parseChangeFeedParams(params("bogus=1")), /Unknown change feed parameter "bogus"\./);
  assert.throws(() => parseChangeFeedParams(params("limit=2&limit=3")), /may appear only once/);
  assert.throws(() => parseChangeFeedParams(params("cursor=v1.x&after=2026-09-01T00:00:00.000Z")), /Use cursor or after/);
  assert.throws(() => parseChangeFeedParams(params("cursor=")), /cursor must not be empty/);
  assert.throws(() => parseChangeFeedParams(params("after=")), /after must not be empty/);
  assert.throws(() => parseChangeFeedParams(params("after=2026-09-01")), /ISO-8601 timestamp with a time component/);
  const after = parseChangeFeedParams(params("after=2026-09-01T00:00:00Z"));
  assert.deepEqual(after.checkpoint, { occurredAt: "2026-09-01T00:00:00.000Z", id: "" });
  assert.equal(after.cursorValue, null);
});

test("readChangeFeed pages forward with a cursor and probes one extra row", async () => {
  const db = new FakeChanges([
    event("a", "2026-09-01T00:00:00.000Z"),
    event("b", "2026-09-01T00:00:00.000Z"),
    event("c", "2026-09-02T00:00:00.000Z"),
  ]);
  const first = await readChangeFeed(db, new URLSearchParams("limit=2"));
  assert.deepEqual(first.data.map((row) => row.id), ["a", "b"]);
  assert.deepEqual(first.page, {
    limit: 2,
    returned: 2,
    has_more: true,
    next_cursor: encodeChangeCursor({ occurredAt: "2026-09-01T00:00:00.000Z", id: "b" }),
  });
  assert.deepEqual(db.queries.at(-1)?.params, [3]);

  const second = await readChangeFeed(db, new URLSearchParams(`limit=2&cursor=${encodeURIComponent(first.page.next_cursor)}`));
  assert.deepEqual(second.data.map((row) => row.id), ["c"]);
  assert.equal(second.page.has_more, false);
  assert.deepEqual(decodeChangeCursor(second.page.next_cursor), {
    occurredAt: "2026-09-02T00:00:00.000Z",
    id: "c",
  });
  assert.deepEqual(db.queries.at(-1)?.params, [
    "2026-09-01T00:00:00.000Z",
    "2026-09-01T00:00:00.000Z",
    "b",
    3,
  ]);
});

test("tied timestamps paginate without duplicates or gaps", async () => {
  const db = new FakeChanges([
    event("a", "2026-09-01T00:00:00.000Z"),
    event("b", "2026-09-01T00:00:00.000Z"),
    event("c", "2026-09-01T00:00:00.000Z"),
  ]);
  const first = await readChangeFeed(db, new URLSearchParams("limit=2"));
  const second = await readChangeFeed(
    db,
    new URLSearchParams(`limit=2&cursor=${encodeURIComponent(first.page.next_cursor)}`)
  );
  assert.deepEqual(first.data.map((row) => row.id), ["a", "b"]);
  assert.deepEqual(second.data.map((row) => row.id), ["c"]);
});

test("an expired checkpoint is a 410 checkpoint_expired error", async () => {
  const db = new FakeChanges([event("a", "2026-09-10T00:00:00.000Z")]);
  const cursor = encodeChangeCursor({ occurredAt: "2026-09-01T00:00:00.000Z", id: "" });
  await assert.rejects(
    readChangeFeed(db, new URLSearchParams(`cursor=${encodeURIComponent(cursor)}`)),
    (error: unknown) => {
      assert.ok(error instanceof ChangeFeedError);
      assert.equal(error.status, 410);
      assert.equal(error.code, "checkpoint_expired");
      assert.equal(
        error.message,
        "This checkpoint predates the retained change history. Run a fresh jobs query and restart from its generated_at."
      );
      return true;
    }
  );
});

test("after includes events at the exact timestamp and never expires", async () => {
  const db = new FakeChanges([
    event("a", "2026-09-01T00:00:00.000Z"),
    event("b", "2026-09-01T00:00:00.000Z"),
    event("c", "2026-09-02T00:00:00.000Z"),
  ]);
  const page = await readChangeFeed(db, new URLSearchParams("after=2026-09-01T00:00:00.000Z"));
  assert.deepEqual(page.data.map((row) => row.id), ["a", "b", "c"]);
  assert.deepEqual(db.queries.at(-1)?.params, [
    "2026-09-01T00:00:00.000Z",
    "2026-09-01T00:00:00.000Z",
    "",
    101,
  ]);
});

test("an empty history returns no rows and a high-water cursor", async () => {
  const db = new FakeChanges([]);
  const page = await readChangeFeed(db, new URLSearchParams());
  assert.deepEqual(page.data, []);
  assert.equal(page.page.returned, 0);
  assert.equal(page.page.has_more, false);
  assert.equal(decodeChangeCursor(page.page.next_cursor).id, "");
});
