// VAL-CROSS-004: quarantine then recovery, end to end through the ingest runner.
//
// (1) a board with ≥20 open rows is ingested; (2) a later cycle returns a payload
// with ≥10 previously-open identities missing at a ratio strictly > 0.5 ⇒ the
// mass guard quarantines: byte-identical row dumps, `closingJobIds: []`, a
// truthful receipt, no freshness advance, no change events; (3) a later cycle
// delivers a healthy COMPLETE payload ⇒ reconciliation applies (disappeared
// identities confirmed-closed, rows retained, stable IDs, freshness advances);
// (4) `/api/v1/changes` (the ported change-feed store the Worker serves) reflects
// the eventual transitions — closures after recovery, strictly none inside the
// quarantine window.
//
// Subtests are named as the contract's evidence lines name them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runIngestCycle } from "../src/ingest/run";
import { readChangeFeed } from "../src/lib/change-feed";
import { planCanonicalClosures } from "../src/lib/ingestion-core";
import { createTestDatabase } from "../tests/helpers/d1";
import { readFixtureJson } from "../tests/helpers/fixtures";
import {
  clockAt,
  countRows,
  createStubFetcher,
  fixtureJsonResponse,
  manifestFixture,
  rows,
} from "../tests/helpers/ingest";
import { assertZeroJobMutation, dumpJobState } from "../tests/helpers/lifecycle";

const FIRST_AT = "2026-09-23T10:00:00.000Z";
const QUARANTINE_AT = "2026-09-23T10:10:00.000Z";
const RECOVERY_AT = "2026-09-23T10:20:00.000Z";
const BOARD = "acme-mass";

type JobRow = { id: string; externalId: string; status: string; closedAt: string | null; lastVerifiedAt: string };

test("VAL-CROSS-004 quarantine then recovery", async (t) => {
  const { driver, dispose } = await createTestDatabase();
  try {
    // The stub serves one board whose payload shrinks and then recovers.
    let payload = fixtureJsonResponse("boards/mass-guard-cycle-1.json");
    const stub = createStubFetcher([{ match: BOARD, respond: () => payload }]);
    const entries = manifestFixture("manifests/mass-guard-flow.json");
    const runCycle = (runKey: string, at: string) =>
      runIngestCycle({
        driver,
        runKey,
        manifestEntries: entries,
        fetcher: stub.fetcher,
        clock: clockAt(at),
      });

    // --- cycle 1: ≥20 open rows ingested, each verified open ---
    const first = await runCycle("ingest:2026-09-23:21", FIRST_AT);
    assert.equal(first.kind, "executed");
    assert.equal(first.summary?.status, "success");
    const openAfterFirst = await rows<JobRow>(
      driver,
      "SELECT id, external_id AS externalId, status, closed_at AS closedAt, last_verified_at AS lastVerifiedAt FROM jobs WHERE board_id=? ORDER BY id",
      [BOARD],
    );
    assert.equal(openAfterFirst.length, 22);
    assert.ok(openAfterFirst.every((row) => row.status === "open"));
    const idsAfterFirst = openAfterFirst.map((row) => row.id);

    let beforeQuarantine = await dumpJobState(driver);

    await t.test(
      "mass-disappearance quarantines — zero job mutation, closingJobIds [], receipt truthful",
      async () => {
        payload = fixtureJsonResponse("boards/mass-guard-cycle-2.json");
        const cycle = await runCycle("ingest:2026-09-23:22", QUARANTINE_AT);
        assert.equal(cycle.kind, "executed");
        const after = await dumpJobState(driver);
        assertZeroJobMutation(beforeQuarantine, after);
        assert.equal(after.changes, beforeQuarantine.changes, "the quarantine emitted change events");

        // The guard's own arithmetic, computed from the live rows and the payload.
        // The ported plan compares against its own literals, so the rows are read
        // through the same `open|closed` → `verified_open|verified_closed` alias
        // the persistence layer applies (§4.1 seam).
        const existing = await rows<{ id: string; externalId: string; status: string }>(
          driver,
          `SELECT id, external_id AS externalId,
            CASE status WHEN 'open' THEN 'verified_open' ELSE 'verified_closed' END AS status
            FROM job_observations WHERE source_id LIKE ? AND status='open'`,
          [`%${BOARD}%`],
        );
        assert.equal(existing.length, 22);
        const observedIds = (
          readFixtureJson("boards/mass-guard-cycle-2.json") as { jobs: Array<{ id: number }> }
        ).jobs.map((job) => String(job.id));
        assert.equal(observedIds.length, 6);
        const plan = planCanonicalClosures(existing, observedIds);
        assert.equal(plan.assessment.status, "quarantined");
        assert.equal(plan.assessment.missingCount, 16);
        assert.ok(plan.assessment.missingRatio > 0.5);
        assert.deepEqual(plan.closingJobIds, []);
        assert.deepEqual(plan.closingExternalIds, []);

        // Truthful receipt: the true observed/missing counts, the ported template.
        const [snapshot] = await rows<{
          status: string;
          observedOpenCount: number;
          missingCount: number;
          missingRatioBps: number;
          quarantineReason: string | null;
        }>(
          driver,
          `SELECT status, observed_open_count AS observedOpenCount, missing_count AS missingCount,
            missing_ratio_bps AS missingRatioBps, quarantine_reason AS quarantineReason
            FROM canonical_source_snapshots WHERE run_id=?`,
          ["ingest:2026-09-23:22"],
        );
        assert.equal(snapshot.status, "quarantined");
        assert.equal(snapshot.observedOpenCount, 6);
        assert.equal(snapshot.missingCount, 16);
        assert.equal(snapshot.missingRatioBps, 7273);
        assert.equal(snapshot.quarantineReason, "mass_deletion_guard");
        const [receipt] = await rows<{
          status: string;
          observedOpenCount: number;
          missingCount: number;
          error: string;
        }>(
          driver,
          `SELECT status, observed_open_count AS observedOpenCount, missing_count AS missingCount, error
            FROM board_runs WHERE run_key=? AND board_id=?`,
          ["ingest:2026-09-23:22", BOARD],
        );
        assert.equal(receipt.status, "quarantined");
        assert.equal(receipt.observedOpenCount, 6);
        assert.equal(receipt.missingCount, 16);
        assert.equal(receipt.error, "mass_deletion_guard: 16 of 22 previously open jobs disappeared");
      },
    );

    await t.test("quarantine — freshness NOT advanced, no change events", async () => {
      const [source] = await rows<{
        lastSuccessfulAt: string | null;
        lastAttemptedAt: string | null;
        consecutiveFailures: number;
        discoveryStatus: string;
        lastError: string | null;
      }>(
        driver,
        `SELECT last_successful_at AS lastSuccessfulAt, last_attempted_at AS lastAttemptedAt,
          consecutive_failures AS consecutiveFailures, discovery_status AS discoveryStatus,
          last_error AS lastError FROM board_sources WHERE board_id=?`,
        [BOARD],
      );
      assert.equal(source.lastSuccessfulAt, FIRST_AT, "quarantine advanced freshness");
      assert.equal(source.lastAttemptedAt, QUARANTINE_AT);
      assert.equal(source.consecutiveFailures, 1);
      assert.equal(source.discoveryStatus, "quarantined");
      assert.ok(source.lastError?.startsWith("mass_deletion_guard:"));

      const [verified] = await rows<{ maxVerified: string | null }>(
        driver,
        "SELECT MAX(last_verified_at) AS maxVerified FROM jobs WHERE board_id=?",
        [BOARD],
      );
      assert.equal(verified.maxVerified, FIRST_AT, "row freshness advanced during quarantine");

      // The quarantine window is empty: no event at the quarantine instant.
      assert.equal(await countRows(driver, "changes", "occurred_at=?", [QUARANTINE_AT]), 0);
      assert.equal(await countRows(driver, "changes"), 22);
      beforeQuarantine = await dumpJobState(driver);
    });

    await t.test(
      "healthy complete payload reconciles — closures applied, rows retained, IDs stable",
      async () => {
        payload = fixtureJsonResponse("boards/mass-guard-cycle-3.json");
        const cycle = await runCycle("ingest:2026-09-23:23", RECOVERY_AT);
        assert.equal(cycle.kind, "executed");
        assert.equal(cycle.summary?.status, "success");

        // Exactly the two identities absent from the healthy payload closed.
        const closed = await rows<JobRow>(
          driver,
          "SELECT id, external_id AS externalId, status, closed_at AS closedAt, last_verified_at AS lastVerifiedAt FROM jobs WHERE board_id=? AND status='closed' ORDER BY external_id",
          [BOARD],
        );
        assert.deepEqual(
          closed.map((row) => [row.externalId, row.status, row.closedAt, row.lastVerifiedAt]),
          [
            ["91021", "closed", RECOVERY_AT, RECOVERY_AT],
            ["91022", "closed", RECOVERY_AT, RECOVERY_AT],
          ],
        );

        // Rows retained under their stable ids: 22 rows, same ids as cycle 1.
        const after = await rows<JobRow>(
          driver,
          "SELECT id, external_id AS externalId, status, closed_at AS closedAt, last_verified_at AS lastVerifiedAt FROM jobs WHERE board_id=? ORDER BY id",
          [BOARD],
        );
        assert.equal(after.length, 22, "recovery deleted rows");
        assert.deepEqual(after.map((row) => row.id), idsAfterFirst, "stable ids changed");
        assert.equal(
          await countRows(driver, "jobs", "board_id=? AND status='open' AND last_verified_at=?", [
            BOARD,
            RECOVERY_AT,
          ]),
          20,
        );

        // Freshness advanced, the source returned to active, prior receipt kept.
        const [source] = await rows<{
          lastSuccessfulAt: string | null;
          consecutiveFailures: number;
          discoveryStatus: string;
          lastError: string | null;
        }>(
          driver,
          `SELECT last_successful_at AS lastSuccessfulAt, consecutive_failures AS consecutiveFailures,
            discovery_status AS discoveryStatus, last_error AS lastError
            FROM board_sources WHERE board_id=?`,
          [BOARD],
        );
        assert.equal(source.lastSuccessfulAt, RECOVERY_AT);
        assert.equal(source.consecutiveFailures, 0);
        assert.equal(source.discoveryStatus, "active");
        assert.equal(source.lastError, null);
        assert.equal(
          await countRows(driver, "canonical_source_snapshots", "run_id=? AND status='quarantined'", [
            "ingest:2026-09-23:22",
          ]),
          1,
          "the quarantine receipt vanished",
        );
        assert.equal(
          await countRows(driver, "changes", "change_type='job_closed' AND occurred_at=?", [RECOVERY_AT]),
          2,
        );
      },
    );

    await t.test(
      "/changes reflects eventual transitions (closures after recovery, none in quarantine window)",
      async () => {
        const feed = await readChangeFeed(driver, new URLSearchParams({ limit: "100" }));
        const events = feed.data as Array<{ id: string; changeType: string; occurredAt: string }>;
        assert.equal(events.length, 24); // 22 opened + 2 closed
        const closes = events.filter((event) => event.changeType === "job_closed");
        assert.equal(closes.length, 2);
        for (const event of closes) {
          assert.equal(event.occurredAt, RECOVERY_AT, "a closure landed outside the recovery cycle");
        }
        assert.equal(
          events.filter((event) => event.occurredAt === QUARANTINE_AT).length,
          0,
          "the quarantine window leaked an event",
        );
        const ordered = events.map((event) => `${event.occurredAt}\u0000${event.id}`);
        assert.deepEqual(ordered, [...ordered].sort(), "the feed is not (occurred_at, id) ordered");

        // Exclusive cursor walk: every event exactly once, in the same order.
        const walked: string[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 20; page += 1) {
          const params = new URLSearchParams({ limit: "5" });
          if (cursor) params.set("cursor", cursor);
          const chunk = await readChangeFeed(driver, params);
          walked.push(...(chunk.data as Array<{ id: string }>).map((event) => event.id));
          cursor = chunk.page.next_cursor;
          if (!chunk.page.has_more) break;
        }
        assert.deepEqual(walked, events.map((event) => event.id));
        assert.equal(new Set(walked).size, walked.length, "the walk repeated an event");
      },
    );
  } finally {
    await dispose();
  }
});
