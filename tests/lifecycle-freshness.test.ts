// Refresh-store integration tests: freshness + failure bookkeeping (VAL-LIFE-029…033).
//
// Exhausted transient failures (network TypeError, timeout-abort, 429-after-retries,
// 5xx-after-retries — produced through the real `retryCanonicalFetch` seam with an
// injected no-op sleep) leave every `jobs`/`job_observations`/`changes` row
// byte-identical and write no snapshot; the only `board_sources` diff is
// `last_attempted_at`/`last_error`/`consecutive_failures`. Freshness advances
// strictly and only on success, and an out-of-order (older) completion cannot
// regress the timestamps or touch rows that are already ahead of it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CanonicalHttpError } from "../src/lib/ats-adapters";
import { retryCanonicalFetch } from "../src/lib/canonical-fetch-retry";
import {
  persistCanonicalFailure,
  persistCanonicalSource,
} from "../src/lib/canonical-refresh-store";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase, type TestDatabase } from "./helpers/d1";
import { installFetchThrower } from "./helpers/fetch-jail";
import {
  assertZeroJobMutation,
  boardSourceRow,
  dumpJobState,
  openIdentities,
  pick,
  seedBoardSource,
  snapshotRows,
} from "./helpers/lifecycle";

let db: TestDatabase;
let driver: MiniflareD1Driver;
let jail: ReturnType<typeof installFetchThrower>;

before(async () => {
  db = await createTestDatabase();
  driver = db.driver;
  jail = installFetchThrower();
});
after(async () => {
  jail.restore();
  await db.dispose();
});

const SEED_NOW = "2026-09-25T09:00:00.000Z";

/** The four transient classes VAL-LIFE-029 requires, as raw fetchers. */
const FAILURE_CLASSES: Array<{
  name: string;
  fetcher: typeof fetch;
  expect: (error: Error) => void;
}> = [
  {
    name: "network TypeError",
    fetcher: (async () => {
      throw new TypeError("network connection lost");
    }) as typeof fetch,
    expect: (error) => assert.ok(error instanceof TypeError),
  },
  {
    name: "timeout-abort",
    fetcher: (async () => {
      throw new Error("The operation was aborted due to timeout");
    }) as typeof fetch,
    expect: (error) => assert.match(error.message, /aborted due to timeout/),
  },
  {
    name: "429 after retries",
    fetcher: (async () =>
      new Response("", { status: 429, headers: { "retry-after": "1" } })) as typeof fetch,
    expect: (error) => {
      assert.ok(error instanceof CanonicalHttpError);
      assert.equal(error.status, 429);
    },
  },
  {
    name: "5xx after retries",
    fetcher: (async () => new Response("", { status: 503 })) as typeof fetch,
    expect: (error) => {
      assert.ok(error instanceof CanonicalHttpError);
      assert.equal(error.status, 503);
    },
  },
];

/** Freshness-relevant state: full row tuples plus the source bookkeeping row. */
async function freshnessState(sourceId: string) {
  const jobs = await driver.query<Record<string, unknown>>(
    `SELECT id, first_seen_at, last_seen_at, last_verified_at, closed_at
      FROM jobs WHERE source_id=? ORDER BY id`,
    [sourceId],
  );
  const observations = await driver.query<Record<string, unknown>>(
    `SELECT id, status, first_seen_at, last_seen_at, last_verified_at, closed_at
      FROM job_observations WHERE source_id=? ORDER BY id`,
    [sourceId],
  );
  const board = await boardSourceRow(driver, sourceId);
  return { jobs, observations, board };
}

function changedColumns(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return Object.keys(after)
    .filter((key) => before[key] !== after[key])
    .sort();
}

/** Exhaust `retryCanonicalFetch` (3 attempts, no real sleeps) and return the error. */
async function exhaustedFailure(boardId: string, fetcher: typeof fetch): Promise<Error> {
  try {
    await retryCanonicalFetch({ provider: "ashby", boardId }, fetcher, 3, async () => {});
  } catch (error) {
    assert.ok(error instanceof Error, "the retry seam must rethrow the last error");
    return error;
  }
  throw new Error(`${boardId}: the fetch was expected to exhaust its retries`);
}

test("exhausted transient failures preserve all job state and write no snapshot", async (t) => {
  let index = 0;
  for (const failureClass of FAILURE_CLASSES) {
    await t.test(failureClass.name, async () => {
      index += 1;
      const source = {
        id: `ashby:freshness-${index}`,
        boardId: `freshness-${index}`,
        provider: "ashby" as const,
        employer: `Freshness Fixture Employer ${index}`,
      };
      await seedBoardSource(driver, source);
      await persistCanonicalSource(
        driver,
        source,
        openIdentities("fresh", 3),
        SEED_NOW,
        `run-freshness-${index}-000001`,
      );
      const before = await dumpJobState(driver);
      const beforeState = await freshnessState(source.id);

      const failure = await exhaustedFailure(source.boardId, failureClass.fetcher);
      failureClass.expect(failure);

      const result = await persistCanonicalFailure(
        driver,
        source,
        "2026-09-25T10:00:00.000Z",
        `run-freshness-${index}-000002`,
        failure,
      );
      assert.equal(result.status, "failed");
      assert.equal(result.quarantineReason, undefined);
      assert.deepEqual(
        [result.observed, result.verified, result.opened, result.closed],
        [0, 0, 0, 0],
      );

      const after = await dumpJobState(driver);
      assertZeroJobMutation(before, after);
      assert.equal(
        (await snapshotRows(driver, `run-freshness-${index}-000002`)).length,
        0,
        "a failed fetch writes no canonical_source_snapshots row",
      );

      const afterState = await freshnessState(source.id);
      assert.deepEqual(afterState.jobs, beforeState.jobs, "jobs timestamps moved on failure");
      assert.deepEqual(
        afterState.observations,
        beforeState.observations,
        "observation timestamps moved on failure",
      );
      assert.equal(afterState.board.last_successful_at, beforeState.board.last_successful_at);
      assert.deepEqual(
        changedColumns(beforeState.board, afterState.board),
        ["consecutive_failures", "last_attempted_at", "last_error"],
        "failure bookkeeping must touch exactly three columns",
      );
      assert.equal(afterState.board.discovery_status, "active");
      assert.equal(afterState.board.last_attempted_at, "2026-09-25T10:00:00.000Z");
      assert.equal(afterState.board.last_error, failure.message.slice(0, 500));
      assert.equal(afterState.board.consecutive_failures, 1);
    });
  }
});

test("consecutive failures accumulate 1→3 and last_error keeps the newest message truncated to 500 chars", async () => {
  const source = {
    id: "ashby:freshness-accumulate",
    boardId: "freshness-accumulate",
    provider: "ashby" as const,
    employer: "Freshness Accumulate Fixture Employer",
  };
  await seedBoardSource(driver, source);
  await persistCanonicalSource(
    driver,
    source,
    openIdentities("accum", 3),
    SEED_NOW,
    "run-accum-000001",
  );
  const boardBefore = await boardSourceRow(driver, source.id);
  const nows = [
    "2026-09-25T10:00:00.000Z",
    "2026-09-25T10:05:00.000Z",
    "2026-09-25T10:10:00.000Z",
  ];
  const errors = [
    new TypeError("first transient failure"),
    new Error("timeout on the second attempt"),
    new TypeError("z".repeat(700)),
  ];
  for (const [index, error] of errors.entries()) {
    const result = await persistCanonicalFailure(
      driver,
      source,
      nows[index],
      `run-accum-00000${index + 2}`,
      error,
    );
    assert.equal(result.status, "failed");
    const board = await boardSourceRow(driver, source.id);
    assert.equal(board.consecutive_failures, index + 1);
    assert.equal(board.last_attempted_at, nows[index]);
    assert.equal(board.last_error, error.message.slice(0, 500));
    assert.ok((board.last_error as string).length <= 500);
  }
  const board = await boardSourceRow(driver, source.id);
  assert.equal((board.last_error as string).length, 500, "long errors are sliced to 500 chars");
  assert.equal(board.last_successful_at, boardBefore.last_successful_at);
  assert.ok(
    String(board.last_attempted_at) > String(boardBefore.last_attempted_at),
    "the attempt clock must be non-decreasing",
  );
});

test("a later success advances freshness strictly and resets the failure state", async () => {
  const source = {
    id: "ashby:freshness-advance",
    boardId: "freshness-advance",
    provider: "ashby" as const,
    employer: "Freshness Advance Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("advance", 3);
  await persistCanonicalSource(driver, source, open, SEED_NOW, "run-advance-000001");
  const beforeState = await freshnessState(source.id);

  await persistCanonicalFailure(
    driver,
    source,
    "2026-09-25T10:00:00.000Z",
    "run-advance-000002",
    new TypeError("network down"),
  );
  await persistCanonicalFailure(
    driver,
    source,
    "2026-09-25T10:05:00.000Z",
    "run-advance-000003",
    new Error("still down"),
  );
  const failed = await boardSourceRow(driver, source.id);
  assert.equal(failed.consecutive_failures, 2);
  assert.equal(failed.last_error, "still down");

  const success = await persistCanonicalSource(
    driver,
    source,
    open,
    "2026-09-25T11:00:00.000Z",
    "run-advance-000004",
  );
  assert.equal(success.status, "success");
  assert.equal(success.closed, 0);

  const afterState = await freshnessState(source.id);
  assert.ok(
    Date.parse(String(afterState.board.last_successful_at)) >
      Date.parse(String(beforeState.board.last_successful_at)),
    "last_successful_at must advance strictly past the pre-failure value",
  );
  const beforeById = new Map(beforeState.jobs.map((row) => [row.id, row]));
  for (const row of afterState.jobs) {
    const beforeRow = beforeById.get(row.id);
    assert.ok(beforeRow, `job ${row.id} disappeared`);
    assert.ok(
      Date.parse(String(row.last_verified_at)) > Date.parse(String(beforeRow.last_verified_at)),
      `jobs.last_verified_at for ${row.id} must advance strictly`,
    );
  }
  const beforeObservations = new Map(beforeState.observations.map((row) => [row.id, row]));
  for (const row of afterState.observations) {
    const beforeRow = beforeObservations.get(row.id);
    assert.ok(beforeRow, `observation ${row.id} disappeared`);
    assert.ok(
      Date.parse(String(row.last_verified_at)) > Date.parse(String(beforeRow.last_verified_at)),
      `job_observations.last_verified_at for ${row.id} must advance strictly`,
    );
    assert.ok(
      Date.parse(String(row.last_seen_at)) > Date.parse(String(beforeRow.last_seen_at)),
      `job_observations.last_seen_at for ${row.id} must advance strictly`,
    );
  }
  assert.deepEqual(
    pick(afterState.board, [
      "last_error",
      "consecutive_failures",
      "discovery_status",
      "quarantine_snapshot_id",
      "quarantine_application_id",
    ]),
    {
      last_error: null,
      consecutive_failures: 0,
      discovery_status: "active",
      quarantine_snapshot_id: null,
      quarantine_application_id: null,
    },
  );
  assert.equal(afterState.board.last_successful_at, "2026-09-25T11:00:00.000Z");
  assert.equal(afterState.board.last_attempted_at, "2026-09-25T11:00:00.000Z");
});

test("freshness is monotonic: an older completing run cannot regress timestamps or touch rows", async () => {
  const source = {
    id: "ashby:freshness-monotonic",
    boardId: "freshness-monotonic",
    provider: "ashby" as const,
    employer: "Freshness Monotonic Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("monotonic", 3);
  const T2 = "2026-09-25T12:00:00.000Z";
  const T1 = "2026-09-25T11:00:00.000Z";
  await persistCanonicalSource(driver, source, open, T2, "run-mono-000001");
  const before = await dumpJobState(driver);

  const stale = await persistCanonicalSource(driver, source, open, T1, "run-mono-000002");
  assert.equal(stale.status, "success");
  assert.equal(stale.opened, 0);
  assert.equal(stale.closed, 0);

  const after = await dumpJobState(driver);
  assert.equal(after.jobs, before.jobs, "rows ahead of the completing run must stay untouched");
  assert.equal(after.observations, before.observations);
  assert.equal(after.changes, before.changes);
  const board = await boardSourceRow(driver, source.id);
  assert.equal(board.last_successful_at, T2, "the CASE guard keeps the newest success clock");
  assert.equal(board.last_attempted_at, T2, "the CASE guard keeps the newest attempt clock");
  const state = await freshnessState(source.id);
  for (const row of state.jobs) {
    assert.equal(row.last_verified_at, T2);
  }
  for (const row of state.observations) {
    assert.equal(row.last_verified_at, T2);
    assert.equal(row.last_seen_at, T2);
  }
  // The receipt is written regardless (verbatim port): the row/bookkeeping
  // updates are the guarded part, not the snapshot insert.
  const receipts = await snapshotRows(driver, "run-mono-000002");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].captured_at, T1);
});
