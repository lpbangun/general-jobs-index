// Refresh-store integration tests: the closure contract (VAL-LIFE-009..013) —
// confirmed-close retains the row and emits one job_closed, closures target the
// missing SOURCE identity (other identities untouched, job re-pointed), unsafe
// snapshots never close anything, structured sources close only after two clean
// misses 24–48h apart, and re-open restores the same row.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  persistCanonicalFailure,
  persistCanonicalSource,
} from "../src/lib/canonical-refresh-store";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase, type TestDatabase } from "./helpers/d1";
import { countRows, normalizedJob, seedBoardSource } from "./helpers/lifecycle";

let db: TestDatabase;
let driver: MiniflareD1Driver;

before(async () => {
  db = await createTestDatabase();
  driver = db.driver;
});
after(async () => {
  await db.dispose();
});

test("a complete payload omitting an open job confirms the close, retains the row and emits one event", async () => {
  const source = {
    id: "ashby:close-board",
    boardId: "close-board",
    provider: "ashby" as const,
    employer: "Close Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const jobA = normalizedJob("close-a");
  const jobB = normalizedJob("close-b");

  await persistCanonicalSource(
    driver,
    source,
    [jobA, jobB],
    "2026-09-23T10:00:00.000Z",
    "run-close-000001",
  );
  const result = await persistCanonicalSource(
    driver,
    source,
    [jobB],
    "2026-09-23T11:00:00.000Z",
    "run-close-000002",
  );
  assert.equal(result.closed, 1);
  assert.equal(result.opened, 0);
  assert.equal(result.status, "success");

  const [row] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM jobs WHERE external_id=?",
    [jobA.externalId],
  );
  assert.ok(row, "the closed row must be RETAINED");
  assert.equal(row.status, "closed");
  assert.equal(row.closed_at, "2026-09-23T11:00:00.000Z");
  assert.equal(row.last_verified_at, "2026-09-23T11:00:00.000Z");
  assert.equal(row.first_seen_at, "2026-09-23T10:00:00.000Z");

  const [observation] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM job_observations WHERE external_id=?",
    [jobA.externalId],
  );
  assert.equal(observation.status, "closed");
  assert.equal(observation.closed_at, "2026-09-23T11:00:00.000Z");
  assert.equal(observation.last_verified_at, "2026-09-23T11:00:00.000Z");

  const closeEvents = await driver.query<Record<string, unknown>>(
    "SELECT * FROM changes WHERE entity_id=? AND change_type='job_closed'",
    [row.id],
  );
  assert.equal(closeEvents.length, 1);
  assert.equal(closeEvents[0].title, `${jobA.title} closed`);
  assert.equal(closeEvents[0].description, "Canonical ashby source no longer lists this role.");
  assert.equal(closeEvents[0].occurred_at, "2026-09-23T11:00:00.000Z");
  assert.equal(closeEvents[0].source_url, jobA.canonicalUrl);
  // The sibling job is untouched.
  const [sibling] = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE external_id=?",
    [jobB.externalId],
  );
  assert.deepEqual(sibling, { status: "open", closed_at: null });
});

test("unsafe snapshots never close anything: every open row stays open with a null closed_at", async () => {
  const source = {
    id: "ashby:unsafe-close-board",
    boardId: "unsafe-close-board",
    provider: "ashby" as const,
    employer: "Unsafe Close Fixture Employer",
  };
  await seedBoardSource(driver, source);
  await persistCanonicalSource(
    driver,
    source,
    [normalizedJob("unsafe-a"), normalizedJob("unsafe-b")],
    "2026-09-23T10:00:00.000Z",
    "run-unsafe-000001",
  );
  const eventsBefore = await countRows(driver, "changes");
  const failure = await persistCanonicalFailure(
    driver,
    source,
    "2026-09-23T11:00:00.000Z",
    "run-unsafe-000002",
    new TypeError("network connection lost"),
  );
  assert.equal(failure.status, "failed");
  assert.equal(failure.closed, 0);
  const rows = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE source_id=? ORDER BY external_id",
    [source.id],
  );
  assert.deepEqual(rows, [
    { status: "open", closed_at: null },
    { status: "open", closed_at: null },
  ]);
  assert.equal(
    await countRows(
      driver,
      "changes",
      "change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)",
      [source.id],
    ),
    0,
  );
  assert.equal(await countRows(driver, "changes"), eventsBefore);
});

test("closure targets the missing source identity: the job survives on its other observation", async () => {
  const employer = "Cascade Fixture Employer";
  const sourceA = {
    id: "ashby:cascade-a",
    boardId: "cascade-a",
    provider: "ashby" as const,
    employer,
  };
  const sourceB = {
    id: "workable:cascade-b",
    boardId: "cascade-b",
    provider: "workable" as const,
    employer,
  };
  await seedBoardSource(driver, sourceA);
  await seedBoardSource(driver, sourceB);
  const base = normalizedJob("cascade-alpha");
  const beta = {
    ...base,
    externalId: "cascade-beta",
    canonicalUrl: "https://apply.workable.com/acme/j/CASCADE1/",
  };

  await persistCanonicalSource(driver, sourceA, [base], "2026-09-23T10:00:00.000Z", "run-cascade-000001");
  await persistCanonicalSource(driver, sourceB, [beta], "2026-09-23T11:00:00.000Z", "run-cascade-000002");
  const [job] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM jobs WHERE external_id=?",
    [base.externalId],
  );

  // Board A's complete payload omits the identity: only that observation closes.
  const scoped = await persistCanonicalSource(
    driver,
    sourceA,
    [],
    "2026-09-23T12:00:00.000Z",
    "run-cascade-000003",
  );
  assert.equal(scoped.closed, 0, "the job still has an active observation");
  assert.equal(
    await countRows(
      driver,
      "changes",
      "change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id IN (?, ?))",
      [sourceA.id, sourceB.id],
    ),
    0,
  );
  const [observationA] = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM job_observations WHERE provider='ashby' AND job_id=?",
    [job.id],
  );
  assert.deepEqual(observationA, { status: "closed", closed_at: "2026-09-23T12:00:00.000Z" });
  const [repointed] = await driver.query<Record<string, unknown>>(
    `SELECT id, status, closed_at, provider, source_id, external_id, canonical_url,
      source, raw_url, evidence_url FROM jobs WHERE id=?`,
    [job.id],
  );
  assert.deepEqual(repointed, {
    id: job.id,
    status: "open",
    closed_at: null,
    provider: "workable",
    source_id: sourceB.id,
    external_id: "cascade-beta",
    canonical_url: beta.canonicalUrl,
    source: "workable",
    raw_url: beta.canonicalUrl,
    evidence_url: beta.canonicalUrl,
  });

  // The last active observation disappearing confirms the close.
  const confirmed = await persistCanonicalSource(
    driver,
    sourceB,
    [],
    "2026-09-23T13:00:00.000Z",
    "run-cascade-000004",
  );
  assert.equal(confirmed.closed, 1);
  const [closedRow] = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE id=?",
    [job.id],
  );
  assert.deepEqual(closedRow, { status: "closed", closed_at: "2026-09-23T13:00:00.000Z" });
  const events = await driver.query<Record<string, unknown>>(
    "SELECT description FROM changes WHERE entity_id=? AND change_type='job_closed'",
    [job.id],
  );
  assert.deepEqual(events, [{ description: "Canonical workable source no longer lists this role." }]);
});

test("two identities of one source vanishing in one payload emit exactly one job_closed", async () => {
  const source = {
    id: "ashby:dedupe-close-board",
    boardId: "dedupe-close-board",
    provider: "ashby" as const,
    employer: "Dedupe Close Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const gamma = normalizedJob("dedupe-gamma");
  const delta = { ...gamma, externalId: "dedupe-delta" };

  await persistCanonicalSource(driver, source, [gamma], "2026-09-23T10:00:00.000Z", "run-dedupe-000001");
  const second = await persistCanonicalSource(
    driver,
    source,
    [delta],
    "2026-09-23T11:00:00.000Z",
    "run-dedupe-000002",
  );
  assert.equal(second.opened, 0);
  const [job] = await driver.query<Record<string, unknown>>("SELECT id FROM jobs WHERE source_id=?", [
    source.id,
  ]);
  assert.equal(await countRows(driver, "job_observations", "job_id=?", [job.id]), 2);
  const [deltaObservation] = await driver.query<Record<string, unknown>>(
    "SELECT match_method FROM job_observations WHERE external_id='dedupe-delta'",
  );
  assert.equal(deltaObservation.match_method, "canonical_url");

  const result = await persistCanonicalSource(
    driver,
    source,
    [],
    "2026-09-23T12:00:00.000Z",
    "run-dedupe-000003",
  );
  assert.equal(result.closed, 1, "one canonical job closes once");
  assert.equal(await countRows(driver, "changes", "entity_id=? AND change_type='job_closed'", [job.id]), 1);
  assert.equal(await countRows(driver, "job_observations", "job_id=? AND status='closed'", [job.id]), 2);
});

test("structured sources close only after two clean misses 24–48h apart", async () => {
  const source = {
    id: "structured:https://careers.example.test/",
    boardId: "https://careers.example.test/",
    provider: "structured" as const,
    employer: "Structured Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const job = normalizedJob("fragile-1", {
    title: "Platform Engineer",
    location: "US eligibility stated in posting",
    remoteStatus: "See posting",
  });

  await persistCanonicalSource(driver, source, [job], "2026-09-20T00:00:00.000Z", "run-fragile-000001");
  const firstMiss = await persistCanonicalSource(
    driver,
    source,
    [],
    "2026-09-20T01:00:00.000Z",
    "run-fragile-000002",
  );
  assert.equal(firstMiss.closed, 0, "a first miss must not close a first-party role");
  const [miss] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM fragile_job_misses WHERE source_id=?",
    [source.id],
  );
  assert.deepEqual(
    { first: miss.first_miss_at, last: miss.last_miss_at, count: miss.clean_miss_count },
    { first: "2026-09-20T01:00:00.000Z", last: "2026-09-20T01:00:00.000Z", count: 1 },
  );
  const [stillOpen] = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE source_id=?",
    [source.id],
  );
  assert.deepEqual(stillOpen, { status: "open", closed_at: null });

  const secondMiss = await persistCanonicalSource(
    driver,
    source,
    [],
    "2026-09-21T01:00:00.000Z",
    "run-fragile-000003",
  );
  assert.equal(secondMiss.closed, 1);
  const [closedRow] = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE source_id=?",
    [source.id],
  );
  assert.deepEqual(closedRow, { status: "closed", closed_at: "2026-09-21T01:00:00.000Z" });
  const [closeEvent] = await driver.query<Record<string, unknown>>(
    "SELECT description FROM changes WHERE change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)",
    [source.id],
  );
  assert.equal(
    closeEvent.description,
    "First-party career source omitted this role in two clean snapshots 24–48 hours apart.",
  );
  assert.equal(await countRows(driver, "fragile_job_misses", "source_id=?", [source.id]), 0);

  // Re-sight clears the ledger; a miss older than 48h resets it instead of closing.
  const second = {
    id: "structured:https://careers.example.test/other",
    boardId: "https://careers.example.test/other",
    provider: "structured" as const,
    employer: "Structured Fixture Employer Two",
  };
  await seedBoardSource(driver, second);
  const other = normalizedJob("fragile-2", {
    title: "Site Reliability Engineer",
    location: "US eligibility stated in posting",
    remoteStatus: "See posting",
  });
  await persistCanonicalSource(driver, second, [other], "2026-09-20T00:00:00.000Z", "run-fragile-100001");
  await persistCanonicalSource(driver, second, [], "2026-09-20T01:00:00.000Z", "run-fragile-100002");
  assert.equal(await countRows(driver, "fragile_job_misses", "source_id=?", [second.id]), 1);
  await persistCanonicalSource(driver, second, [other], "2026-09-20T02:00:00.000Z", "run-fragile-100003");
  assert.equal(await countRows(driver, "fragile_job_misses", "source_id=?", [second.id]), 0);
  await persistCanonicalSource(driver, second, [], "2026-09-20T03:00:00.000Z", "run-fragile-100004");
  const stale = await persistCanonicalSource(
    driver,
    second,
    [],
    "2026-09-22T04:00:00.000Z",
    "run-fragile-100005",
  );
  assert.equal(stale.closed, 0, "a miss older than 48h restarts the ledger");
  const [reset] = await driver.query<Record<string, unknown>>(
    "SELECT first_miss_at, clean_miss_count FROM fragile_job_misses WHERE source_id=?",
    [second.id],
  );
  assert.deepEqual(reset, {
    first_miss_at: "2026-09-22T04:00:00.000Z",
    clean_miss_count: 1,
  });
});

test("re-open after a close reuses the same row, clears closed_at and re-emits job_opened", async () => {
  const source = {
    id: "lever:reopen-board",
    boardId: "reopen-board",
    provider: "lever" as const,
    employer: "Reopen Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const job = normalizedJob("reopen-1");

  await persistCanonicalSource(driver, source, [job], "2026-09-23T10:00:00.000Z", "run-reopen-000001");
  await persistCanonicalSource(driver, source, [], "2026-09-23T11:00:00.000Z", "run-reopen-000002");
  const [closed] = await driver.query<Record<string, unknown>>("SELECT id FROM jobs WHERE source_id=?", [
    source.id,
  ]);
  const reopened = await persistCanonicalSource(
    driver,
    source,
    [job],
    "2026-09-23T12:00:00.000Z",
    "run-reopen-000003",
  );
  assert.equal(reopened.opened, 1);

  const [row] = await driver.query<Record<string, unknown>>("SELECT * FROM jobs WHERE id=?", [
    closed.id,
  ]);
  assert.equal(row.id, closed.id);
  assert.equal(row.status, "open");
  assert.equal(row.closed_at, null);
  assert.equal(row.last_seen_at, "2026-09-23T12:00:00.000Z");
  assert.equal(row.last_verified_at, "2026-09-23T12:00:00.000Z");
  assert.equal(await countRows(driver, "jobs", "source_id=?", [source.id]), 1);
  assert.equal(await countRows(driver, "job_observations", "source_id=?", [source.id]), 1);
  const openedEvents = "entity_id IN (SELECT id FROM jobs WHERE source_id=?)";
  assert.equal(
    await countRows(driver, "changes", `change_type='job_opened' AND ${openedEvents}`, [source.id]),
    2,
  );
  assert.equal(
    await countRows(driver, "changes", `change_type='job_closed' AND ${openedEvents}`, [source.id]),
    1,
  );

  // Plain re-observation of an already-open job emits nothing further.
  await persistCanonicalSource(driver, source, [job], "2026-09-23T13:00:00.000Z", "run-reopen-000004");
  assert.equal(
    await countRows(driver, "changes", `change_type='job_opened' AND ${openedEvents}`, [source.id]),
    2,
  );
});
