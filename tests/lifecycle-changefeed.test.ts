// Change feed against a REAL D1 (miniflare) through the driver seam.
//
// Covers the store-level halves of the ported change-feed contract: deterministic
// `(occurredAt, id)` event keys, the `v1.<base64url({t,i})>` cursor round trip,
// exclusive pagination under tied timestamps, the `after=<ISO>` derivation and
// the 410 `checkpoint_expired` recovery path with the full ported message.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeChangeCursor,
  encodeChangeCursor,
  parseChangeFeedParams,
  readChangeFeed,
} from "../src/lib/change-feed";
import { ChangeFeedError } from "../src/lib/change-feed-contract";
import { changeEventId, stableIdentityHash } from "../src/lib/ingestion-core";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase } from "./helpers/d1";

const EXPIRED_MESSAGE =
  "This checkpoint predates the retained change history. Run a fresh jobs query and restart from its generated_at.";

type SeedEvent = {
  id: string;
  occurredAt: string;
  changeType?: string;
  entityId?: string;
  title?: string;
};

async function seedEvent(driver: MiniflareD1Driver, event: SeedEvent): Promise<void> {
  await driver.run(
    `INSERT OR IGNORE INTO changes (
      id, entity_type, entity_id, change_type, title, description, occurred_at, source_url
    ) VALUES (?, 'job', ?, ?, ?, 'desc', ?, ?)`,
    [
      event.id,
      event.entityId ?? "job_1",
      event.changeType ?? "job_opened",
      event.title ?? "Registered Nurse opened",
      event.occurredAt,
      "https://jobs.example/job_1",
    ],
  );
}

/** Independent expression of the ported digest, used to cross-check ids. */
function crossComputedHash(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const byte of new TextEncoder().encode(value)) {
    first = Math.imul(first ^ byte, 0x01000193);
    second = Math.imul(second ^ byte, 0x85ebca6b);
  }
  const hex = (input: number) => (input >>> 0).toString(16).padStart(8, "0");
  return `${hex(first)}${hex(second)}`;
}

async function walkFeed(
  driver: MiniflareD1Driver,
  limit: number,
): Promise<{ ids: string[]; hasMore: boolean[]; cursors: string[] }> {
  const ids: string[] = [];
  const hasMore: boolean[] = [];
  const cursors: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    const result = await readChangeFeed(driver, params);
    for (const row of result.data) ids.push(row.id);
    hasMore.push(result.page.has_more);
    cursors.push(result.page.next_cursor);
    if (!result.page.has_more || result.data.length === 0) break;
    cursor = result.page.next_cursor;
  }
  return { ids, hasMore, cursors };
}

const sortedIds = (events: SeedEvent[]) =>
  [...events]
    .sort((left, right) =>
      left.occurredAt === right.occurredAt
        ? left.id < right.id
          ? -1
          : left.id > right.id
            ? 1
            : 0
        : left.occurredAt < right.occurredAt
          ? -1
          : 1,
    )
    .map((event) => event.id);

test("event keys are deterministic changeEventId values with the short kind segment", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const jobId = "job_1";
    const runId = "2026-09-23T10:00:00.000Z";

    for (const kind of ["open", "close", "update"] as const) {
      const id = changeEventId(kind, jobId, runId);
      assert.equal(id, `change_${kind}_${jobId}_${crossComputedHash(runId)}`);
      assert.equal(id, `change_${kind}_${jobId}_${stableIdentityHash(runId)}`);
      assert.match(id, /^change_(open|close|update)_job_1_[0-9a-f]{16}$/);
      assert.ok(!id.includes("job_opened") && !id.includes("job_closed"));
    }

    // Deterministic across calls and distinct per (kind, job, revision).
    const revisions = ["run-a", "run-b"];
    const ids = new Set<string>();
    for (const kind of ["open", "close", "update"] as const) {
      for (const revision of revisions) {
        const first = changeEventId(kind, jobId, revision);
        assert.equal(first, changeEventId(kind, jobId, revision));
        ids.add(first);
      }
    }
    assert.equal(ids.size, 6);

    // The row carries the run timestamp and the long enum in `change_type`.
    await seedEvent(driver, {
      id: changeEventId("open", jobId, runId),
      occurredAt: runId,
      changeType: "job_opened",
      entityId: jobId,
    });
    const [row] = await driver.query<{ id: string; changeType: string; occurredAt: string }>(
      "SELECT id, change_type AS changeType, occurred_at AS occurredAt FROM changes",
    );
    assert.equal(row.id, changeEventId("open", jobId, runId));
    assert.equal(row.changeType, "job_opened");
    assert.equal(row.occurredAt, runId);

    // A retried identical event cannot duplicate (INSERT OR IGNORE).
    await seedEvent(driver, {
      id: changeEventId("open", jobId, runId),
      occurredAt: runId,
      changeType: "job_opened",
      entityId: jobId,
    });
    const [count] = await driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM changes");
    assert.equal(count.n, 1);
  } finally {
    await dispose();
  }
});

test("cursor round trip: v1.<base64url({t,i})> survives awkward ids", () => {
  const checkpoints = [
    { occurredAt: "2026-09-23T10:00:00.000Z", id: "change_open_job_1_0123456789abcdef" },
    { occurredAt: "2026-09-23T10:00:00.000Z", id: "change+close/job=2_ünïcode-é" },
    { occurredAt: "1970-01-01T00:00:00.000Z", id: "" },
  ];
  for (const checkpoint of checkpoints) {
    const encoded = encodeChangeCursor(checkpoint);
    assert.match(encoded, /^v1\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeChangeCursor(encoded), checkpoint);
  }
  // Verbatim port quirk (documented, not corrected): the wire encoder is the
  // ported `btoa`, so an id outside the Latin-1 range cannot be encoded. Real
  // ids are `change_<kind>_<jobId>_<16 hex>` (ASCII), so this is unreachable
  // in production and is asserted here only to pin the boundary.
  assert.throws(() =>
    encodeChangeCursor({ occurredAt: "2026-09-23T10:00:00.000Z", id: "change_open_✓" }),
  );

  const malformed = [
    "",
    "v1.",
    "v2.eyJ0IjoiMjAyNi0wOS0yM1QxMDowMDowMC4wMDBaIiwiaSI6IiJ9",
    "garbage",
    "v1.!!!!",
    `v1.${Buffer.from("hello").toString("base64url")}`,
    `v1.${Buffer.from("[]").toString("base64url")}`,
    `v1.${Buffer.from('{"t":123,"i":"a"}').toString("base64url")}`,
    `v1.${Buffer.from('{"t":"not-a-date","i":"a"}').toString("base64url")}`,
    `v1.${Buffer.from('{"t":"2026-09-23T10:00:00.000Z"}').toString("base64url")}`,
  ];
  for (const value of malformed) {
    assert.throws(
      () => decodeChangeCursor(value),
      (error: unknown) =>
        error instanceof ChangeFeedError && error.message === "Invalid change cursor.",
      `expected "${value}" to be rejected`,
    );
  }
});

test("exclusive pagination walks a tied-timestamp feed with no duplicate and no gap", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const t0 = "2026-09-23T10:00:00.000Z";
    const t1 = "2026-09-23T11:00:00.000Z";
    const t2 = "2026-09-23T09:00:00.000Z";
    const tied = [1, 2, 3, 4, 5].map((index) => ({
      id: `change_open_job_${index}_111111111111111${index}`,
      occurredAt: t0,
    }));
    const mixed = [
      { id: "change_open_job_6_2222222222222221", occurredAt: t2 },
      { id: "change_open_job_7_2222222222222222", occurredAt: t2 },
      { id: "change_open_job_8_2222222222222223", occurredAt: t2 },
      { id: "change_close_job_9_3333333333333331", occurredAt: t1 },
      { id: "change_close_job_10_3333333333333332", occurredAt: t1 },
    ];
    // Shuffled insertion: order in the table must not matter.
    const shuffled = [tied[2], tied[0], tied[4], tied[1], tied[3], mixed[4], mixed[0], mixed[3], mixed[1], mixed[2]];
    for (const event of shuffled) await seedEvent(driver, event);

    const [tie] = await driver.query<{ tied: number }>(
      `SELECT COUNT(*) AS tied FROM (SELECT occurred_at FROM changes GROUP BY occurred_at HAVING COUNT(*) > 1)`,
    );
    assert.ok(tie.tied >= 1);

    const expected = sortedIds(shuffled);
    assert.equal(expected.length, 10);

    for (const limit of [1, 2, 10]) {
      const walked = await walkFeed(driver, limit);
      assert.deepEqual(walked.ids, expected, `limit=${limit} walk diverged`);
      assert.equal(new Set(walked.ids).size, walked.ids.length, `limit=${limit} duplicated a row`);
      // has_more is true exactly while events remain.
      const pageCount = walked.hasMore.length;
      for (let index = 0; index < pageCount - 1; index += 1) {
        assert.equal(walked.hasMore[index], true);
      }
      assert.equal(walked.hasMore[pageCount - 1], false);
      // Every cursor is the page tail (exclusive resume point).
      for (const cursor of walked.cursors.slice(0, -1)) {
        assert.match(cursor, /^v1\.[A-Za-z0-9_-]+$/);
      }
    }

    // A cursor issued mid-feed resumes strictly after its (occurredAt, id).
    const firstPage = await readChangeFeed(driver, new URLSearchParams({ limit: "3" }));
    assert.equal(firstPage.page.has_more, true);
    const tail = firstPage.data[firstPage.data.length - 1];
    assert.deepEqual(decodeChangeCursor(firstPage.page.next_cursor), {
      occurredAt: tail.occurredAt,
      id: tail.id,
    });
    const secondPage = await readChangeFeed(
      driver,
      new URLSearchParams({ limit: "3", cursor: firstPage.page.next_cursor }),
    );
    assert.equal(
      secondPage.data.some((row) => row.id === tail.id),
      false,
      "cursor re-delivered the page tail",
    );
    assert.deepEqual(
      [...firstPage.data, ...secondPage.data].map((row) => row.id),
      expected.slice(0, 6),
    );
  } finally {
    await dispose();
  }
});

test("after=<ISO> derives {occurredAt, id: ''} and includes the boundary timestamp", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const boundary = "2026-09-23T10:00:00.000Z";
    const events = [
      { id: "change_open_job_1_aaaaaaaaaaaaaaa1", occurredAt: "2026-09-23T09:00:00.000Z" },
      { id: "change_open_job_2_aaaaaaaaaaaaaaa2", occurredAt: boundary },
      { id: "change_open_job_3_aaaaaaaaaaaaaaa3", occurredAt: boundary },
      { id: "change_open_job_4_aaaaaaaaaaaaaaa4", occurredAt: "2026-09-23T11:00:00.000Z" },
    ];
    for (const event of events) await seedEvent(driver, event);

    const parsed = parseChangeFeedParams(new URLSearchParams(`after=${boundary}`));
    assert.equal(parsed.limit, 100);
    assert.equal(parsed.cursorValue, null);
    assert.deepEqual(parsed.checkpoint, { occurredAt: boundary, id: "" });

    const page = await readChangeFeed(driver, new URLSearchParams(`after=${boundary}`));
    assert.deepEqual(
      page.data.map((row) => row.id),
      ["change_open_job_2_aaaaaaaaaaaaaaa2", "change_open_job_3_aaaaaaaaaaaaaaa3", "change_open_job_4_aaaaaaaaaaaaaaa4"],
    );

    const rejections: Array<[string, RegExp]> = [
      [`cursor=${encodeChangeCursor({ occurredAt: boundary, id: "" })}&after=${boundary}`, /Use cursor or after/],
      ["limit=0", /limit must be between 1 and 100/],
      ["limit=101", /limit must be between 1 and 100/],
      ["limit=-1", /limit must be between 1 and 100/],
      ["unknown=1", /Unknown change feed parameter/],
      ["limit=1&limit=2", /may appear only once/],
    ];
    for (const [query, pattern] of rejections) {
      assert.throws(
        () => parseChangeFeedParams(new URLSearchParams(query)),
        (error: unknown) => error instanceof ChangeFeedError && pattern.test(error.message),
        `expected "${query}" to be rejected`,
      );
    }
  } finally {
    await dispose();
  }
});

test("expired checkpoint yields the exact 410 checkpoint_expired error; the MIN boundary stays valid", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const oldest = "2026-09-23T09:00:00.000Z";
    const events = [
      { id: "change_open_job_1_bbbbbbbbbbbbbbb1", occurredAt: oldest },
      { id: "change_open_job_2_bbbbbbbbbbbbbbb2", occurredAt: "2026-09-23T09:30:00.000Z" },
      { id: "change_open_job_3_bbbbbbbbbbbbbbb3", occurredAt: "2026-09-23T10:00:00.000Z" },
      { id: "change_open_job_4_bbbbbbbbbbbbbbb4", occurredAt: "2026-09-23T10:30:00.000Z" },
    ];
    for (const event of events) await seedEvent(driver, event);

    // Prune the two oldest events: the retention floor moves to 10:00Z.
    await driver.run("DELETE FROM changes WHERE occurred_at < ?", ["2026-09-23T10:00:00.000Z"]);
    const [floor] = await driver.query<{ value: string }>("SELECT MIN(occurred_at) AS value FROM changes");
    assert.equal(floor.value, "2026-09-23T10:00:00.000Z");

    const expired = encodeChangeCursor({
      occurredAt: "2026-09-23T09:00:00.000Z",
      id: "change_open_job_1_bbbbbbbbbbbbbbb1",
    });
    await assert.rejects(
      readChangeFeed(driver, new URLSearchParams({ cursor: expired })),
      (error: unknown) => {
        assert.ok(error instanceof ChangeFeedError);
        assert.equal(error.message, EXPIRED_MESSAGE);
        assert.equal(error.status, 410);
        assert.equal(error.code, "checkpoint_expired");
        return true;
      },
    );

    // A cursor exactly at the floor is NOT expired and resumes exclusively after it.
    const atFloor = await readChangeFeed(
      driver,
      new URLSearchParams({ cursor: encodeChangeCursor({ occurredAt: floor.value, id: "" }) }),
    );
    assert.deepEqual(
      atFloor.data.map((row) => row.id),
      ["change_open_job_3_bbbbbbbbbbbbbbb3", "change_open_job_4_bbbbbbbbbbbbbbb4"],
    );

    const afterFloorTail = await readChangeFeed(
      driver,
      new URLSearchParams({
        cursor: encodeChangeCursor({ occurredAt: floor.value, id: "change_open_job_3_bbbbbbbbbbbbbbb3" }),
      }),
    );
    assert.deepEqual(
      afterFloorTail.data.map((row) => row.id),
      ["change_open_job_4_bbbbbbbbbbbbbbb4"],
    );
  } finally {
    await dispose();
  }
});
