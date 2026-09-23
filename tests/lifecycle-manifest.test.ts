// VAL-LIFE-050 / VAL-INV-008: the ingest runner never auto-ingests a board whose
// manifest entry is not `approved`.
//
// The fixture manifest `fixtures/manifests/mixed-review-status.json` carries
// 2 approved + 1 pending + 1 retired board, and the fetch stub answers 200 for
// EVERY board's endpoint — so a fetch for a non-approved board would be
// recorded, not merely fail. `board_runs` gets no row for a skipped board; the
// run receipt lists it as `skipped` / `not_approved`.
//
// The second half covers the M1 offline path: which manifest a bare run reads,
// and what the checked-in fixture lifecycle seeds in ONE cycle (the read
// surfaces' prelude state, including the tied `job_closed` timestamps).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  FIXTURE_LIFECYCLE_MANIFEST_PATH,
  parseIngestArgs,
  resolveManifest,
  runIngestCycle,
} from "../src/ingest/run";
import { createTestDatabase } from "./helpers/d1";
import {
  clockAt,
  countRows,
  createStubFetcher,
  fixtureJsonResponse,
  manifestFixture,
  rows,
} from "./helpers/ingest";

const FIRST_CYCLE = "ingest:2026-09-23:1";
const SECOND_CYCLE = "ingest:2026-09-23:2";
const THIRD_CYCLE = "ingest:2026-09-23:3";

/** Every endpoint the mixed fixture could reach answers 200 (reachable-but-forbidden). */
function mixedStub() {
  return createStubFetcher([
    {
      match: "boards-api.greenhouse.io/v1/boards/acme-health",
      respond: () => fixtureJsonResponse("providers/greenhouse.json"),
    },
    {
      match: "api.ashbyhq.com/posting-api/job-board/acme-labs",
      respond: () => fixtureJsonResponse("providers/ashby.json"),
    },
    { match: "api.lever.co", respond: () => fixtureJsonResponse("providers/lever.json") },
    { match: "workable.com", respond: () => fixtureJsonResponse("providers/workable.json") },
  ]);
}

test("approved-only: pending and retired boards are skipped with a reason and never fetched", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const stub = mixedStub();
    const execution = await runIngestCycle({
      driver,
      runKey: FIRST_CYCLE,
      manifestEntries: manifestFixture("manifests/mixed-review-status.json"),
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-23T10:00:00.000Z"),
    });
    assert.equal(execution.kind, "executed");
    const summary = execution.summary;
    assert.ok(summary);

    // Per-endpoint fetch calls: exactly the two approved boards, once each.
    assert.equal(stub.countFor("acme-health"), 1);
    assert.equal(stub.countFor("acme-labs"), 1);
    assert.equal(stub.countFor("acme-logistics"), 0, "pending board was fetched");
    assert.equal(stub.countFor("acme-retail"), 0, "retired board was fetched");

    // Run receipt: both skipped boards listed with status + reason.
    assert.deepEqual(summary.skipped_boards, [
      {
        board_id: "acme-logistics",
        employer: "Acme Logistics",
        review_status: "pending",
        status: "skipped",
        reason: "not_approved",
      },
      {
        board_id: "acme-retail",
        employer: "Acme Retail",
        review_status: "retired",
        status: "skipped",
        reason: "not_approved",
      },
    ]);
    assert.equal(summary.boards.approved, 2);
    assert.equal(summary.boards.attempted, 2);
    assert.equal(summary.boards.skipped, 2);

    // No rows anywhere for the skipped boards.
    for (const boardId of ["acme-logistics", "acme-retail"]) {
      assert.equal(
        await countRows(driver, "jobs", "board_id=?", [boardId]),
        0,
        `jobs gained a row for ${boardId}`,
      );
      assert.equal(
        await countRows(driver, "job_observations", "source_id LIKE ?", [`%${boardId}%`]),
        0,
        `job_observations gained a row for ${boardId}`,
      );
      assert.equal(
        await countRows(driver, "board_runs", "board_id=?", [boardId]),
        0,
        `board_runs gained a row for ${boardId}`,
      );
    }
    // The approved boards did land, and did receipt.
    assert.equal(await countRows(driver, "jobs"), 4);
    const receipts = await rows<{ boardId: string; status: string }>(
      driver,
      "SELECT board_id AS boardId, status FROM board_runs WHERE run_key=? ORDER BY board_id",
      [FIRST_CYCLE],
    );
    assert.deepEqual(
      receipts.map((row) => [row.boardId, row.status]),
      [
        ["acme-health", "ok"],
        ["acme-labs", "ok"],
      ],
    );

    // A second cycle with a fresh key re-evaluates the gate: still zero fetches.
    const second = mixedStub();
    const secondRun = await runIngestCycle({
      driver,
      runKey: SECOND_CYCLE,
      manifestEntries: manifestFixture("manifests/mixed-review-status.json"),
      fetcher: second.fetcher,
      clock: clockAt("2026-09-23T10:05:00.000Z"),
    });
    assert.equal(secondRun.kind, "executed");
    assert.equal(second.countFor("acme-logistics"), 0);
    assert.equal(second.countFor("acme-retail"), 0);
    assert.equal(secondRun.summary?.boards.skipped, 2);
  } finally {
    await dispose();
  }
});

test("a board is fetched only after its entry flips to approved", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const entries = manifestFixture("manifests/mixed-review-status.json");
    const pendingBoard = entries.find((entry) => entry.board_id === "acme-logistics");
    assert.equal(pendingBoard?.review_status, "pending");

    const beforeFlip = mixedStub();
    await runIngestCycle({
      driver,
      runKey: FIRST_CYCLE,
      manifestEntries: entries,
      fetcher: beforeFlip.fetcher,
      clock: clockAt("2026-09-23T10:00:00.000Z"),
    });
    assert.equal(beforeFlip.countFor("api.lever.co"), 0);

    // The reviewed flip (M2's decision): now the same board is fetched.
    const flipped = entries.map((entry) =>
      entry.board_id === "acme-logistics" ? { ...entry, review_status: "approved" as const } : entry,
    );
    const afterFlip = mixedStub();
    const execution = await runIngestCycle({
      driver,
      runKey: THIRD_CYCLE,
      manifestEntries: flipped,
      fetcher: afterFlip.fetcher,
      clock: clockAt("2026-09-23T10:10:00.000Z"),
    });
    assert.equal(afterFlip.countFor("api.lever.co"), 1);
    assert.equal(execution.summary?.boards.approved, 3);
    assert.equal(execution.summary?.boards.skipped, 1);
    assert.equal(await countRows(driver, "jobs", "board_id=?", ["acme-logistics"]), 2);
  } finally {
    await dispose();
  }
});

test("a bare run resolves the fixture lifecycle while the registry does not exist", () => {
  // The contract's bare `pnpm ingest --run-key <key>`: no --manifest, no registry
  // yet (M2 curates it) → the checked-in fixture lifecycle, offline, local.
  const fallback = resolveManifest({ manifestExists: () => false });
  assert.equal(fallback.source, "fixture-lifecycle");
  assert.equal(fallback.fixtureMode, true);
  assert.equal(fallback.manifestPath, FIXTURE_LIFECYCLE_MANIFEST_PATH);
  assert.ok(fallback.entries.some((entry) => entry.board_id === "acme-mass"));

  // Once the registry exists it wins, and the cycle is a real (network) one.
  const registry = resolveManifest({
    manifestExists: () => true,
    registryPath: "fixtures/manifests/mixed-review-status.json",
  });
  assert.equal(registry.source, "registry");
  assert.equal(registry.fixtureMode, false);

  // An explicit manifest is never silently swapped, and --fixtures forces the jail.
  const explicit = resolveManifest({ manifestPath: "fixtures/manifests/mixed-review-status.json" });
  assert.equal(explicit.source, "arguments");
  assert.equal(explicit.fixtureMode, false);
  assert.equal(resolveManifest({ fixtures: true, manifestExists: () => false }).fixtureMode, true);
});

test("the fixture lifecycle seeds the read-surface state in one cycle", async () => {
  const { driver, dispose } = await createTestDatabase();
  const before = readFileSync(FIXTURE_LIFECYCLE_MANIFEST_PATH, "utf8");
  try {
    const execution = await runIngestCycle({
      driver,
      runKey: "test-run-1",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt("2026-09-23T10:00:00.000Z"),
    });
    assert.equal(execution.kind, "executed");
    const summary = execution.summary;
    assert.ok(summary);
    assert.equal(summary.manifest_source, "arguments");
    assert.equal(summary.fixture_mode, true);

    // 22 postings opened, then the smaller payload closed exactly two of them;
    // the update board opens its two rows one baseline step earlier and drifts
    // one title at the cycle instant (the read surfaces' `job_updated` case).
    assert.equal(summary.boards.approved, 5);
    assert.equal(summary.boards.skipped, 2);
    assert.equal(await countRows(driver, "jobs", "status='open'"), 26);
    const closed = await rows<{ id: string; closedAt: string; lastVerifiedAt: string }>(
      driver,
      `SELECT id, closed_at AS closedAt, last_verified_at AS lastVerifiedAt FROM jobs
        WHERE status='closed' ORDER BY id`,
    );
    assert.deepEqual(
      closed.map((row) => row.id),
      [
        "job_greenhouse_acme-mass_91021_b5402bbe390c333a",
        "job_greenhouse_acme-mass_91022_b4402a2bb32068cf",
      ],
      "the two missing identities are confirmed closed and retained",
    );
    assert.ok(closed.every((row) => row.closedAt === "2026-09-23T10:00:00.000Z"));
    assert.ok(closed.every((row) => row.lastVerifiedAt === "2026-09-23T10:00:00.000Z"));

    // The tied-timestamp case: two job_closed events share ONE occurred_at, and
    // the lifecycle boards' baseline opens sit one baseline step earlier (the
    // other boards refresh once, in the cycle's own instant).
    const closes = await rows<{ occurredAt: string; events: number }>(
      driver,
      `SELECT occurred_at AS occurredAt, COUNT(*) AS events FROM changes
        WHERE change_type='job_closed' GROUP BY occurred_at`,
    );
    assert.deepEqual(closes, [{ occurredAt: "2026-09-23T10:00:00.000Z", events: 2 }]);
    const opens = await rows<{ occurredAt: string; events: number }>(
      driver,
      `SELECT occurred_at AS occurredAt, COUNT(*) AS events FROM changes
        WHERE change_type='job_opened' GROUP BY occurred_at ORDER BY occurred_at`,
    );
    assert.deepEqual(opens, [
      { occurredAt: "2026-09-23T09:59:58.000Z", events: 24 },
      { occurredAt: "2026-09-23T10:00:00.000Z", events: 4 },
    ]);
    const updates = await rows<{ occurredAt: string; events: number }>(
      driver,
      `SELECT occurred_at AS occurredAt, COUNT(*) AS events FROM changes
        WHERE change_type='job_updated' GROUP BY occurred_at ORDER BY occurred_at`,
    );
    assert.deepEqual(updates, [{ occurredAt: "2026-09-23T10:00:00.000Z", events: 1 }]);

    // Receipts: one per attempted board; the failing board reports the failure and
    // the pending/retired boards have no receipt at all.
    const receipts = await rows<{ boardId: string; status: string; requests: number; bytes: number }>(
      driver,
      `SELECT board_id AS boardId, status, requests, bytes FROM board_runs
        WHERE run_key='test-run-1' ORDER BY board_id`,
    );
    assert.deepEqual(
      receipts.map((row) => [row.boardId, row.status]),
      [
        ["acme-fail", "failed"],
        ["acme-health", "ok"],
        ["acme-labs", "ok"],
        ["acme-mass", "ok"],
        ["acme-update", "ok"],
      ],
    );
    const mass = receipts.find((row) => row.boardId === "acme-mass");
    assert.equal(mass?.requests, 2, "the fixture history is two payload reads");
    assert.ok((mass?.bytes ?? 0) > 0);
    assert.equal(await countRows(driver, "board_runs", "board_id=?", ["acme-logistics"]), 0);
    assert.equal(await countRows(driver, "board_runs", "board_id=?", ["acme-retail"]), 0);
    assert.equal(summary.status, "partial_success");

    // Fixture material is read-only: no write-back, not one byte changed.
    assert.equal(readFileSync(FIXTURE_LIFECYCLE_MANIFEST_PATH, "utf8"), before);

    // A re-run of the same key is a replay: no work, no mutation.
    const replay = await runIngestCycle({
      driver,
      runKey: "test-run-1",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt("2026-09-23T10:10:00.000Z"),
    });
    assert.equal(replay.kind, "replayed");
    assert.equal(await countRows(driver, "changes", "occurred_at=?", ["2026-09-23T10:10:00.000Z"]), 0);
  } finally {
    await dispose();
  }
});

test("a test:fail cycle leaves the board under test unrefreshed, then recovers", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const seed = await runIngestCycle({
      driver,
      runKey: "test-run-1",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt("2026-09-23T10:00:00.000Z"),
    });
    assert.equal(seed.kind, "executed");
    const freshness = async () =>
      (
        await rows<{ at: string }>(
          driver,
          "SELECT MAX(last_verified_at) AS at FROM jobs WHERE board_id='acme-mass'",
        )
      )[0]?.at;
    const before = await freshness();
    assert.equal(before, "2026-09-23T10:00:00.000Z");

    // The freshness-hold scenario: the board under test must NOT be refreshed.
    const failing = await runIngestCycle({
      driver,
      runKey: "test:fail:1",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt("2026-09-23T10:20:00.000Z"),
    });
    assert.equal(failing.kind, "executed");
    assert.equal(await freshness(), before, "a failed fetch advanced freshness");
    const failingReceipts = await rows<{ boardId: string; status: string }>(
      driver,
      `SELECT board_id AS boardId, status FROM board_runs
        WHERE run_key='test:fail:1' ORDER BY board_id`,
    );
    assert.deepEqual(
      failingReceipts.map((row) => [row.boardId, row.status]),
      [
        ["acme-fail", "failed"],
        ["acme-health", "ok"],
        ["acme-labs", "ok"],
        ["acme-mass", "failed"],
        ["acme-update", "ok"],
      ],
      "failure isolation: one board's failure does not stop the cycle",
    );
    assert.equal(
      await countRows(driver, "changes", "occurred_at=?", ["2026-09-23T10:20:00.000Z"]),
      0,
      "a failed cycle wrote a change event",
    );

    // A later healthy cycle advances freshness again.
    const recovering = await runIngestCycle({
      driver,
      runKey: "test:ok:2",
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: clockAt("2026-09-23T10:30:00.000Z"),
    });
    assert.equal(recovering.kind, "executed");
    assert.ok(
      Date.parse((await freshness()) ?? "") > Date.parse(before),
      "the recovery cycle did not advance freshness",
    );
    assert.equal(await countRows(driver, "jobs", "status='closed'"), 2);
  } finally {
    await dispose();
  }
});

test("the CLI parses the -- separator, the fixture flags, and an unresolved target", () => {
  const parsed = parseIngestArgs(["--", "--run-key", "test-run-1", "--fixtures"]);
  assert.equal(parsed.runKey, "test-run-1");
  assert.equal(parsed.fixtures, true);
  assert.equal(parsed.manifestPath, null, "no manifest given: the cycle resolves it");
  assert.equal(parsed.mode, null, "the target follows the manifest source");
  assert.equal(parsed.applySchema, null);

  const remote = parseIngestArgs(["--run-key", "ingest:2026-09-23:1", "--remote"]);
  assert.equal(remote.mode, "remote");
  assert.equal(remote.fixtures, false);

  assert.throws(() => parseIngestArgs(["--run-key", "x", "--nope"]), /Unknown option --nope/);
  assert.throws(() => parseIngestArgs(["--run-key"]), /Missing value for --run-key/);
});
