// VAL-MAN-042 (offline form; the M3 live leg is reports/cycle-1 when a real
// cycle fails — cycle 1 had zero failures, disclosed there): a failed ingest
// attempt writes failure bookkeeping and NEVER lies about success.
//
// The case runs the REAL runner path offline (fixture jail, fetch-thrower
// installed) against the checked-in lifecycle manifest:
//
//   * `test-run-1` fetches `acme-mass` successfully and stores its rows;
//   * the `test:fail:1` cycle then fails that same board through its declared
//     `fail_run_key_prefixes` (a permanent 404 transport),
//
// and asserts: the receipt and the manifest `last_status` report the failure
// (never `ok`), `last_attempted_at`/`last_error`/`consecutive_failures` move,
// while `last_successful_at` and every row's `last_verified_at` stay at their
// pre-attempt values with zero job mutation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIXTURE_LIFECYCLE_MANIFEST_PATH, runIngestCycle } from "../src/ingest/run";
import type { D1Driver } from "../src/db/d1-driver";
import { createTestDatabase } from "../tests/helpers/d1";
import { installFetchThrower } from "../tests/helpers/fetch-jail";
import { clockAt, rows } from "../tests/helpers/ingest";

const BOARD = "acme-mass";
const HEALTHY_CYCLE_AT = "2026-09-23T10:00:00.000Z";
const FAILING_CYCLE_AT = "2026-09-23T10:20:00.000Z";

type BoardSourceRow = {
  last_attempted_at: string | null;
  last_successful_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  discovery_status: string;
};

async function boardSourceRow(driver: D1Driver, boardId: string): Promise<BoardSourceRow> {
  const [row] = await rows<BoardSourceRow>(
    driver,
    `SELECT last_attempted_at, last_successful_at, last_error, consecutive_failures,
            discovery_status
       FROM board_sources WHERE board_id=?`,
    [boardId],
  );
  assert.ok(row, `board_sources row for ${boardId} is missing`);
  return row;
}

async function maxVerifiedAt(driver: D1Driver, boardId: string): Promise<string | null> {
  const [row] = await rows<{ at: string | null }>(
    driver,
    "SELECT MAX(last_verified_at) AS at FROM jobs WHERE board_id=?",
    [boardId],
  );
  return row?.at ?? null;
}

/** Full row dumps for ONE board (the other boards legitimately refresh). */
async function boardState(driver: D1Driver, boardId: string): Promise<{
  jobs: string;
  observations: string;
  jobIds: string[];
}> {
  const jobs = await rows<{ id: string }>(driver, "SELECT * FROM jobs WHERE board_id=? ORDER BY id", [
    boardId,
  ]);
  const observations = await rows<Record<string, unknown>>(
    driver,
    `SELECT * FROM job_observations
      WHERE source_id IN (SELECT id FROM board_sources WHERE board_id=?) ORDER BY id`,
    [boardId],
  );
  return {
    jobs: JSON.stringify(jobs),
    observations: JSON.stringify(observations),
    jobIds: jobs.map((job) => job.id),
  };
}

/** Change events naming ONE board's jobs (any timestamp). */
async function changeEventsForJobs(driver: D1Driver, jobIds: readonly string[]): Promise<number> {
  if (!jobIds.length) return 0;
  const placeholders = jobIds.map(() => "?").join(",");
  const [row] = await rows<{ count: number }>(
    driver,
    `SELECT COUNT(*) AS count FROM changes WHERE entity_id IN (${placeholders})`,
    [...jobIds],
  );
  return Number(row?.count ?? 0);
}

test("failed fetch updates attempt fields, preserves freshness", async () => {
  const jail = installFetchThrower();
  const { driver, dispose } = await createTestDatabase();
  try {
    // 1. A healthy cycle: the board is fetched, stored and its freshness moves.
    const healthy = await runIngestCycle({
      driver,
      runKey: "test-run-1",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt(HEALTHY_CYCLE_AT),
    });
    assert.equal(healthy.kind, "executed");
    const beforeBoard = await boardSourceRow(driver, BOARD);
    assert.equal(beforeBoard.last_successful_at, HEALTHY_CYCLE_AT);
    assert.equal(beforeBoard.last_error, null);
    const beforeFreshness = await maxVerifiedAt(driver, BOARD);
    assert.equal(beforeFreshness, HEALTHY_CYCLE_AT);
    const beforeState = await boardState(driver, BOARD);
    const beforeChanges = await changeEventsForJobs(driver, beforeState.jobIds);

    // 2. The freshness-hold cycle: the same board fails (declared 404 transport).
    const failing = await runIngestCycle({
      driver,
      runKey: "test:fail:1",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt(FAILING_CYCLE_AT),
    });
    assert.equal(failing.kind, "executed");
    const summary = failing.summary;
    assert.ok(summary, "the failing cycle must still produce a run summary");
    const receipt = summary.receipts.find((item) => item.board_id === BOARD);
    assert.ok(receipt, "the failed board must still receipt its attempt");
    assert.equal(receipt.status, "failed");
    assert.ok(receipt.error && receipt.error.length > 0, "the failure carries its error");
    assert.ok(receipt.requests >= 1, "the attempt made at least one request");
    assert.equal(receipt.verified, 0);
    assert.equal(receipt.opened, 0);
    assert.equal(receipt.closed, 0);

    // The write-back reports the failure — never `ok`.
    const written = failing.manifest.find((entry) => entry.board_id === BOARD);
    assert.equal(written?.last_status, "failed");
    assert.equal(written?.last_fetched_at, receipt.completed_at);

    // Attempt bookkeeping moved; the success fields did not.
    const afterBoard = await boardSourceRow(driver, BOARD);
    assert.equal(afterBoard.last_attempted_at, FAILING_CYCLE_AT);
    assert.ok((afterBoard.last_error ?? "").length > 0, "last_error records the failure");
    assert.equal(afterBoard.consecutive_failures, beforeBoard.consecutive_failures + 1);
    assert.equal(
      afterBoard.last_successful_at,
      beforeBoard.last_successful_at,
      "a failed attempt advanced last_successful_at",
    );

    // Freshness held and zero state loss for the failed board (other boards in
    // the same cycle legitimately refresh — the isolation rule is per board).
    assert.equal(await maxVerifiedAt(driver, BOARD), beforeFreshness);
    const afterState = await boardState(driver, BOARD);
    assert.equal(afterState.jobs, beforeState.jobs, "a failed fetch mutated a jobs row");
    assert.equal(
      afterState.observations,
      beforeState.observations,
      "a failed fetch mutated a job_observations row",
    );
    assert.equal(
      await changeEventsForJobs(driver, afterState.jobIds),
      beforeChanges,
      "a failed fetch wrote a change event for the board",
    );
  } finally {
    jail.restore();
    await dispose();
  }
});

test("a permanently failing board never reports ok and keeps its request counters", async () => {
  const jail = installFetchThrower();
  const { driver, dispose } = await createTestDatabase();
  try {
    const execution = await runIngestCycle({
      driver,
      runKey: "test:fail:2",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt(FAILING_CYCLE_AT),
    });
    assert.equal(execution.kind, "executed");
    const receipt = execution.summary?.receipts.find((item) => item.board_id === "acme-fail");
    assert.ok(receipt);
    assert.equal(receipt.status, "failed");
    assert.ok(receipt.requests >= 1, "a failed attempt still counts its request");
    assert.equal(typeof receipt.bytes, "number");
    const [persisted] = await rows<{ status: string; requests: number }>(
      driver,
      "SELECT status, requests FROM board_runs WHERE run_key=? AND board_id=?",
      ["test:fail:2", "acme-fail"],
    );
    assert.equal(persisted?.status, "failed", "board_runs must persist the failure status");
    assert.ok((persisted?.requests ?? 0) >= 1);
    const board = await boardSourceRow(driver, "acme-fail");
    assert.equal(board.last_successful_at, null, "a never-successful board gains no success clock");
    assert.ok((board.last_error ?? "").length > 0);
  } finally {
    jail.restore();
    await dispose();
  }
});
