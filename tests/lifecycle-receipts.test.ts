// VAL-LIFE-053: run receipts reconstruct each cycle, and one board's failure or
// quarantine never stops the rest of the cycle.
//
// Fixture manifest `fixtures/manifests/receipts-cycle.json` carries
// A = acme-health (ok), B = acme-mass (quarantined after a seeded 22-job board),
// C = acme-flaky (fetch fails with 500 → ported 3-attempt budget) and
// D = acme-logistics (pending → skipped, no `board_runs` row).
import assert from "node:assert/strict";
import { test } from "node:test";
import { runIngestCycle } from "../src/ingest/run";
import { createTestDatabase } from "./helpers/d1";
import {
  clockAt,
  countRows,
  createStubFetcher,
  fixtureJsonResponse,
  manifestFixture,
  rows,
} from "./helpers/ingest";

const SEED_RUN = "ingest:2026-09-23:1";
const CYCLE = "ingest:2026-09-23:2";

type BoardRunRow = {
  boardId: string;
  status: string;
  requests: number;
  bytes: number;
  observedOpenCount: number;
  missingCount: number;
  error: string | null;
  completedAt: string | null;
};

test("run receipts reconstruct the cycle: per-board counters, statuses, failure isolation", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    // The mass-guard payload starts healthy (22 postings) and shrinks for the
    // measured cycle: the quarantine must be a REAL guard trip, not a seed gap.
    let massPayload = fixtureJsonResponse("boards/mass-guard-cycle-1.json");
    const stub = createStubFetcher([
      {
        match: "boards-api.greenhouse.io/v1/boards/acme-health",
        respond: () => fixtureJsonResponse("providers/greenhouse.json"),
      },
      { match: "boards-api.greenhouse.io/v1/boards/acme-mass", respond: () => massPayload },
      { match: "boards-api.greenhouse.io/v1/boards/acme-flaky", respond: () => new Response("upstream exploded", { status: 500 }) },
      { match: "api.lever.co", respond: () => fixtureJsonResponse("providers/lever.json") },
    ]);
    const entries = manifestFixture("manifests/receipts-cycle.json");

    const seed = await runIngestCycle({
      driver,
      runKey: SEED_RUN,
      manifestEntries: entries,
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-23T09:00:00.000Z"),
    });
    assert.equal(seed.kind, "executed");
    assert.equal(await countRows(driver, "jobs", "board_id=? AND status='open'", ["acme-mass"]), 22);
    const callsAfterSeed = stub.calls.length;

    // Cycle under test: mass payload shrinks to 6 of 22 identities.
    massPayload = fixtureJsonResponse("boards/mass-guard-cycle-2.json");
    const execution = await runIngestCycle({
      driver,
      runKey: CYCLE,
      manifestEntries: entries,
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-23T09:30:00.000Z"),
    });
    assert.equal(execution.kind, "executed");
    const summary = execution.summary;
    assert.ok(summary);

    // --- per-board receipts (the ONE board_runs schema) ---
    const receipts = await rows<BoardRunRow>(
      driver,
      `SELECT board_id AS boardId, status, requests, bytes,
        observed_open_count AS observedOpenCount, missing_count AS missingCount,
        error, completed_at AS completedAt
        FROM board_runs WHERE run_key=? ORDER BY board_id`,
      [CYCLE],
    );
    assert.deepEqual(
      receipts.map((receipt) => [receipt.boardId, receipt.status]),
      [
        ["acme-flaky", "failed"],
        ["acme-health", "ok"],
        ["acme-mass", "quarantined"],
      ],
    );
    for (const receipt of receipts) {
      assert.ok(Number.isInteger(receipt.requests) && receipt.requests >= 1, `${receipt.boardId} requests`);
      assert.ok(Number.isInteger(receipt.bytes) && receipt.bytes >= 0, `${receipt.boardId} bytes`);
      assert.ok(receipt.completedAt, `${receipt.boardId} completed_at`);
    }
    const byBoard = new Map(receipts.map((receipt) => [receipt.boardId, receipt]));
    // A: one request, two stored postings (the Toronto posting is not US-eligible).
    assert.equal(byBoard.get("acme-health")?.requests, 1);
    assert.ok((byBoard.get("acme-health")?.bytes ?? 0) > 0);
    assert.equal(byBoard.get("acme-health")?.observedOpenCount, 2);
    assert.equal(byBoard.get("acme-health")?.missingCount, 0);
    // B: mass-guard quarantine with the TRUE counts and the ported error template.
    assert.equal(byBoard.get("acme-mass")?.observedOpenCount, 6);
    assert.equal(byBoard.get("acme-mass")?.missingCount, 16);
    assert.equal(
      byBoard.get("acme-mass")?.error,
      "mass_deletion_guard: 16 of 22 previously open jobs disappeared",
    );
    // C: three attempts (the ported retry budget) then a recorded failure.
    assert.equal(byBoard.get("acme-flaky")?.requests, 3);
    assert.match(String(byBoard.get("acme-flaky")?.error), /500/);

    // --- receipt-JSON counters reconcile (VAL-LIFE-053) ---
    const summaryByBoard = new Map(summary.receipts.map((receipt) => [receipt.board_id, receipt]));
    assert.equal(summaryByBoard.get("acme-health")?.verified, 2);
    assert.equal(summaryByBoard.get("acme-health")?.observed, 2);
    for (const boardId of ["acme-mass", "acme-flaky"]) {
      const receipt = summaryByBoard.get(boardId);
      assert.equal(receipt?.verified, 0, `${boardId} verified`);
      assert.equal(receipt?.opened, 0, `${boardId} opened`);
      assert.equal(receipt?.closed, 0, `${boardId} closed`);
    }
    assert.equal(summaryByBoard.get("acme-mass")?.quarantine_reason, "mass_deletion_guard");

    // --- skipped board: run receipt only, no board_runs row ---
    assert.deepEqual(summary.skipped_boards.map((board) => board.board_id), ["acme-logistics"]);
    assert.equal(summary.skipped_boards[0]?.status, "skipped");
    assert.equal(summary.skipped_boards[0]?.reason, "not_approved");
    assert.equal(await countRows(driver, "board_runs", "board_id=?", ["acme-logistics"]), 0);

    // --- failure isolation: A's rows exist despite B/C failing ---
    assert.equal(await countRows(driver, "jobs", "board_id=? AND status='open'", ["acme-health"]), 2);
    assert.equal(await countRows(driver, "jobs", "board_id=? AND status='open'", ["acme-mass"]), 22);
    assert.equal(await countRows(driver, "jobs", "board_id=?", ["acme-flaky"]), 0);

    // --- run-level receipt ---
    const [runRow] = await rows<{
      runKey: string;
      startedAt: string;
      completedAt: string | null;
      status: string;
      metricsJson: string;
    }>(
      driver,
      `SELECT run_key AS runKey, started_at AS startedAt, completed_at AS completedAt,
        status, metrics_json AS metricsJson FROM ingestion_runs WHERE run_key=?`,
      [CYCLE],
    );
    assert.equal(runRow.runKey, CYCLE);
    assert.equal(runRow.completedAt, "2026-09-23T09:30:00.000Z");
    // Ported run-level formula: successes/attempts = 1/3 < 0.5 ⇒ failed.
    assert.equal(runRow.status, "failed");
    const metrics = JSON.parse(runRow.metricsJson) as Record<string, unknown>;
    assert.deepEqual(metrics.boards_by_status, {
      ok: 1,
      failed: 1,
      partial: 0,
      quarantined: 1,
      skipped: 1,
    });
    assert.ok(Number(metrics.requests) >= 3, `metrics requests ${String(metrics.requests)}`);
    assert.equal(Number(metrics.boards_attempted), 3);
    assert.equal(Number(metrics.boards_skipped), 1);
    assert.equal(metrics.overall_status, "failed");

    // The cycle's fetch work is exactly the three attempted boards.
    assert.equal(stub.calls.length - callsAfterSeed, 1 + 1 + 3);

    // --- one join reconstructs the cycle (the D5 query shape) ---
    const joined = await rows<{ boardId: string; status: string; requests: number; bytes: number }>(
      driver,
      `SELECT b.board_id AS boardId, b.status, b.requests, b.bytes
        FROM board_runs b JOIN ingestion_runs r ON r.run_key = b.run_key
        WHERE b.run_key=? ORDER BY b.board_id`,
      [CYCLE],
    );
    assert.equal(joined.length, 3);
    assert.equal(joined.reduce((sum, row) => sum + row.requests, 0), 5);
  } finally {
    await dispose();
  }
});
