// Refresh-store integration tests: quarantine durability + reconciliation
// (VAL-LIFE-051/052). Quarantine receipts are never deleted or rewritten by
// later runs (the success path clears only the `board_sources` pointers), and a
// later complete healthy payload is assessed on its own merits — closures then
// apply, and the source returns to `active`.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fetchCanonicalBoard } from "../src/lib/ats-adapters";
import {
  persistCanonicalFailure,
  persistCanonicalSource,
} from "../src/lib/canonical-refresh-store";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase, type TestDatabase } from "./helpers/d1";
import { installFetchThrower } from "./helpers/fetch-jail";
import {
  boardSourceRow,
  countRows,
  openIdentities,
  pick,
  seedBoardSource,
  snapshotMemberCounts,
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

/** The error the REAL workable adapter raises for a non-JSON 200 body. */
async function incompleteWorkableError(boardId: string): Promise<Error> {
  const fetcher = (async () =>
    new Response("not json", {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    await fetchCanonicalBoard("workable", boardId, fetcher);
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.match(error.message, /workable board .* returned an incomplete payload/);
    return error;
  }
  throw new Error(`${boardId}: the non-JSON body must be rejected`);
}

test("quarantine receipts survive later successful runs untouched", async () => {
  const source = {
    id: "workable:quarantine-durable",
    boardId: "quarantine-durable",
    provider: "workable" as const,
    employer: "Quarantine Durable Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("durable", 3);
  await persistCanonicalSource(driver, source, open, "2026-09-26T09:00:00.000Z", "run-quar-000000");

  const error = await incompleteWorkableError(source.boardId);
  const quarantined = await persistCanonicalFailure(
    driver,
    source,
    "2026-09-26T10:00:00.000Z",
    "run-quar-000001",
    error,
  );
  assert.equal(quarantined.status, "quarantined");
  assert.equal(quarantined.quarantineReason, "incomplete_payload");
  const [receipt] = await snapshotRows(driver, "run-quar-000001");
  assert.equal(receipt.id, `run-quar-000001:${source.id}`);
  const membersBefore = await snapshotMemberCounts(driver, receipt.id as string);

  // Three later runs: one healthy payload that also opens a new identity, then
  // two steady-state refreshes.
  const steady = [...open, ...openIdentities("durable-new", 1)];
  for (const [index, now] of [
    "2026-09-26T11:00:00.000Z",
    "2026-09-26T12:00:00.000Z",
    "2026-09-26T13:00:00.000Z",
  ].entries()) {
    const result = await persistCanonicalSource(
      driver,
      source,
      steady,
      now,
      `run-quar-00000${index + 2}`,
    );
    assert.equal(result.status, "success");
  }

  assert.equal(
    await countRows(driver, "canonical_source_snapshots", "source_id=? AND status='quarantined'", [
      source.id,
    ]),
    1,
    "the run-1 receipt must still be the only quarantined receipt",
  );
  const [after] = await snapshotRows(driver, "run-quar-000001");
  assert.deepEqual(after, receipt, "the run-1 receipt must be byte-identical");
  assert.deepEqual(
    pick(after, [
      "status",
      "existing_open_count",
      "observed_open_count",
      "missing_count",
      "missing_ratio_bps",
      "quarantine_reason",
    ]),
    {
      status: "quarantined",
      existing_open_count: 3,
      observed_open_count: 0,
      missing_count: 3,
      missing_ratio_bps: 10000,
      quarantine_reason: "incomplete_payload",
    },
  );
  assert.deepEqual(await snapshotMemberCounts(driver, receipt.id as string), membersBefore);

  const board = await boardSourceRow(driver, source.id);
  assert.deepEqual(
    pick(board, [
      "discovery_status",
      "last_error",
      "consecutive_failures",
      "quarantine_snapshot_id",
      "quarantine_application_id",
      "last_successful_at",
    ]),
    {
      discovery_status: "active",
      last_error: null,
      consecutive_failures: 0,
      quarantine_snapshot_id: null,
      quarantine_application_id: null,
      last_successful_at: "2026-09-26T13:00:00.000Z",
    },
  );
});

test("a healthy payload after a mass-guard quarantine reconciles: exactly the omitted identities close", async () => {
  const source = {
    id: "ashby:guard-reconcile",
    boardId: "guard-reconcile",
    provider: "ashby" as const,
    employer: "Guard Reconcile Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("reconcile-open", 20);
  await persistCanonicalSource(driver, source, open, "2026-09-26T09:00:00.000Z", "run-rec-000000");

  // Run 1 trips the mass guard: 9 of 20 previous identities survive, 21 new ones
  // join. Nothing is written to jobs/observations/changes.
  const guardPayload = [...open.slice(0, 9), ...openIdentities("reconcile-new", 21)];
  const guard = await persistCanonicalSource(
    driver,
    source,
    guardPayload,
    "2026-09-26T10:00:00.000Z",
    "run-rec-000001",
  );
  assert.equal(guard.status, "quarantined");
  assert.equal(guard.error, "mass_deletion_guard: 11 of 20 previously open jobs disappeared");
  const [receipt] = await snapshotRows(driver, "run-rec-000001");
  const membersBefore = await snapshotMemberCounts(driver, receipt.id as string);
  assert.deepEqual(membersBefore, { observed: 30, missing: 11, existing: 20 });

  // Run 2 is a complete healthy payload omitting exactly 2 of the 20 originals.
  const healthy = open.slice(0, 18);
  const result = await persistCanonicalSource(
    driver,
    source,
    healthy,
    "2026-09-26T11:00:00.000Z",
    "run-rec-000002",
  );
  assert.equal(result.status, "success");
  assert.deepEqual(
    [result.observed, result.verified, result.opened, result.closed],
    [18, 18, 0, 2],
  );

  const closedRows = await driver.query<Record<string, unknown>>(
    "SELECT external_id, status, closed_at, first_seen_at FROM jobs WHERE source_id=? AND status='closed' ORDER BY external_id",
    [source.id],
  );
  assert.deepEqual(
    closedRows.map((row) => row.external_id),
    [open[18].externalId, open[19].externalId],
  );
  for (const row of closedRows) {
    assert.equal(row.closed_at, "2026-09-26T11:00:00.000Z");
    assert.equal(row.first_seen_at, "2026-09-26T09:00:00.000Z", "closed rows are retained");
  }
  assert.equal(
    await countRows(driver, "jobs", "source_id=? AND status='open'", [source.id]),
    18,
  );
  const closeEvents = await driver.query<Record<string, unknown>>(
    `SELECT title, description, occurred_at FROM changes
      WHERE change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)
      ORDER BY title`,
    [source.id],
  );
  assert.equal(closeEvents.length, 2, "exactly two job_closed events");
  for (const event of closeEvents) {
    assert.equal(event.description, "Canonical ashby source no longer lists this role.");
    assert.equal(event.occurred_at, "2026-09-26T11:00:00.000Z");
  }
  const verified = await driver.query<Record<string, unknown>>(
    "SELECT last_verified_at FROM jobs WHERE source_id=? AND status='open'",
    [source.id],
  );
  for (const row of verified) {
    assert.equal(row.last_verified_at, "2026-09-26T11:00:00.000Z");
  }

  // The source returns to active and the run-1 receipt is still intact.
  const board = await boardSourceRow(driver, source.id);
  assert.deepEqual(
    pick(board, [
      "discovery_status",
      "last_error",
      "consecutive_failures",
      "quarantine_snapshot_id",
      "quarantine_application_id",
      "last_successful_at",
    ]),
    {
      discovery_status: "active",
      last_error: null,
      consecutive_failures: 0,
      quarantine_snapshot_id: null,
      quarantine_application_id: null,
      last_successful_at: "2026-09-26T11:00:00.000Z",
    },
  );
  const [after] = await snapshotRows(driver, "run-rec-000001");
  assert.deepEqual(after, receipt);
  assert.deepEqual(await snapshotMemberCounts(driver, receipt.id as string), membersBefore);
  assert.equal(await countRows(driver, "jobs", "source_id=?", [source.id]), 20);
});

test("an incomplete-payload quarantine is not sticky: the next complete payload is assessed on its own merits", async () => {
  const source = {
    id: "workable:quarantine-reconcile",
    boardId: "quarantine-reconcile",
    provider: "workable" as const,
    employer: "Quarantine Reconcile Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("sticky", 3);
  await persistCanonicalSource(driver, source, open, "2026-09-26T09:00:00.000Z", "run-sticky-000000");

  const error = await incompleteWorkableError(source.boardId);
  const quarantined = await persistCanonicalFailure(
    driver,
    source,
    "2026-09-26T10:00:00.000Z",
    "run-sticky-000001",
    error,
  );
  assert.equal(quarantined.status, "quarantined");
  const [receipt] = await snapshotRows(driver, "run-sticky-000001");

  // Run 2 omits one identity and opens one new one.
  const result = await persistCanonicalSource(
    driver,
    source,
    [open[0], open[1], ...openIdentities("sticky-new", 1)],
    "2026-09-26T11:00:00.000Z",
    "run-sticky-000002",
  );
  assert.equal(result.status, "success");
  assert.deepEqual(
    [result.observed, result.verified, result.opened, result.closed],
    [3, 3, 1, 1],
  );
  const [closedRow] = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE external_id=?",
    [open[2].externalId],
  );
  assert.deepEqual(closedRow, { status: "closed", closed_at: "2026-09-26T11:00:00.000Z" });
  assert.equal(
    await countRows(
      driver,
      "changes",
      "change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)",
      [source.id],
    ),
    1,
  );
  assert.equal(await countRows(driver, "jobs", "source_id=? AND status='open'", [source.id]), 3);

  const board = await boardSourceRow(driver, source.id);
  assert.deepEqual(
    pick(board, [
      "discovery_status",
      "last_error",
      "consecutive_failures",
      "quarantine_snapshot_id",
      "quarantine_application_id",
      "last_successful_at",
    ]),
    {
      discovery_status: "active",
      last_error: null,
      consecutive_failures: 0,
      quarantine_snapshot_id: null,
      quarantine_application_id: null,
      last_successful_at: "2026-09-26T11:00:00.000Z",
    },
  );
  const [after] = await snapshotRows(driver, "run-sticky-000001");
  assert.deepEqual(after, receipt);
  assert.equal(
    await countRows(driver, "canonical_source_snapshots", "source_id=? AND status='quarantined'", [
      source.id,
    ]),
    1,
  );
});
