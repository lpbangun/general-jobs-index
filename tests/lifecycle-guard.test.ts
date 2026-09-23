// Refresh-store integration tests: the mass-deletion guard (VAL-LIFE-023…028).
//
// The guard constants/predicate are asserted verbatim from the source text, the
// full {19,20,21}×{9,10,11} boundary matrix plus the named ratio vectors are
// classified at full float precision, exactly-0.5 closes normally (STRICT `>`),
// above-boundary disappearance quarantines with ZERO job mutation and a truthful
// `observed_open_count`, below-minima legs always apply their closures, and
// null/partial observations never close anything.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { ATS_ADAPTER_VERSION, fetchCanonicalBoard } from "../src/lib/ats-adapters";
import {
  assessCanonicalSnapshot,
  jobsToCloseAfterFetch,
  MASS_DELETION_GUARD,
  planCanonicalClosures,
  snapshotFingerprint,
} from "../src/lib/ingestion-core";
import {
  persistCanonicalFailure,
  persistCanonicalSource,
} from "../src/lib/canonical-refresh-store";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase, type TestDatabase } from "./helpers/d1";
import { installFetchThrower, requestUrl, type FetchInput } from "./helpers/fetch-jail";
import {
  assertZeroJobMutation,
  boardSourceRow,
  countRows,
  dumpJobState,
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

const SEED_NOW = "2026-09-25T09:00:00.000Z";
const RUN_NOW = "2026-09-25T10:00:00.000Z";

type BoundaryVector = { existing: number; missing: number; status: "accepted" | "quarantined" };

/** The authoritative matrix (decision #20) plus the named ratio vectors. */
const BOUNDARY_MATRIX: BoundaryVector[] = [
  { existing: 19, missing: 9, status: "accepted" },
  { existing: 19, missing: 10, status: "accepted" },
  { existing: 19, missing: 11, status: "accepted" },
  { existing: 20, missing: 9, status: "accepted" },
  { existing: 20, missing: 10, status: "accepted" }, // exactly 0.5 — flagship strict-`>` case
  { existing: 20, missing: 11, status: "quarantined" },
  { existing: 21, missing: 9, status: "accepted" },
  { existing: 21, missing: 10, status: "accepted" },
  { existing: 21, missing: 11, status: "quarantined" },
  { existing: 100, missing: 51, status: "quarantined" }, // exactly 0.51
  { existing: 20, missing: 18, status: "quarantined" }, // 0.9
  { existing: 20, missing: 20, status: "quarantined" },
  { existing: 22, missing: 10, status: "accepted" },
  { existing: 20, missing: 0, status: "accepted" },
  { existing: 0, missing: 0, status: "accepted" },
];

test("the ported guard constants, strict comparison and message template are verbatim", () => {
  const core = readFileSync(new URL("../src/lib/ingestion-core.ts", import.meta.url), "utf8");
  const store = readFileSync(
    new URL("../src/lib/canonical-refresh-store.ts", import.meta.url),
    "utf8",
  );
  assert.match(core, /minimumExistingOpen: 20/);
  assert.match(core, /minimumMissing: 10/);
  assert.match(core, /maximumAcceptedMissingRatio: 0\.5/);
  assert.match(core, /missingRatio > MASS_DELETION_GUARD\.maximumAcceptedMissingRatio/);
  assert.doesNotMatch(
    core,
    /missingRatio >= MASS_DELETION_GUARD\.maximumAcceptedMissingRatio/,
    "the ratio comparison must stay STRICT `>`",
  );
  assert.match(core, /reason: quarantined \? "mass_deletion_guard" as const : null/);
  assert.match(core, /closingJobIds: \[\] as string\[\]/);
  assert.match(
    store,
    /mass_deletion_guard: \$\{missingCount\} of \$\{existingOpenCount\} previously open jobs disappeared/,
  );
  assert.deepEqual(MASS_DELETION_GUARD, {
    minimumExistingOpen: 20,
    minimumMissing: 10,
    maximumAcceptedMissingRatio: 0.5,
  });
});

test("assessCanonicalSnapshot classifies every matrix cell at full float precision", () => {
  for (const vector of BOUNDARY_MATRIX) {
    const observed = vector.existing - vector.missing;
    assert.deepEqual(
      assessCanonicalSnapshot(vector.existing, observed),
      {
        status: vector.status,
        existingOpenCount: vector.existing,
        observedOpenCount: observed,
        missingCount: vector.missing,
        missingRatio: vector.existing ? vector.missing / vector.existing : 0,
        reason: vector.status === "quarantined" ? "mass_deletion_guard" : null,
      },
      `(${vector.existing}, ${vector.missing}) must classify as ${vector.status}`,
    );
  }
  // The flagship strict-`>` proof: 10/20 is exactly 0.5 and must NOT quarantine.
  assert.deepEqual(assessCanonicalSnapshot(20, 10), {
    status: "accepted",
    existingOpenCount: 20,
    observedOpenCount: 10,
    missingCount: 10,
    missingRatio: 0.5,
    reason: null,
  });
  assert.equal(assessCanonicalSnapshot(20, 10).missingRatio, 10 / 20);
  assert.equal(assessCanonicalSnapshot(100, 49).missingRatio, 51 / 100);
  assert.equal(assessCanonicalSnapshot(100, 49).status, "quarantined");
});

test("planCanonicalClosures applies the matrix, empties quarantine closures and reports the true observed size", () => {
  for (const vector of BOUNDARY_MATRIX) {
    const missingIds = Array.from({ length: vector.missing }, (_, index) => `missing-${index}`);
    const retainedIds = Array.from(
      { length: vector.existing - vector.missing },
      (_, index) => `retained-${index}`,
    );
    const existing = [...missingIds, ...retainedIds].map((externalId, index) => ({
      id: `job-${index}`,
      externalId,
      status: "verified_open",
    }));
    // Two brand-new identities prove `observedOpenCount` is the observed SET
    // size, not the retained-overlap count the ratio is derived from.
    const observed = [...retainedIds, "brand-new-1", "brand-new-2"];
    const plan = planCanonicalClosures(existing, observed);
    assert.equal(plan.assessment.status, vector.status);
    assert.equal(plan.assessment.missingCount, vector.missing);
    assert.equal(plan.assessment.missingRatio, vector.existing ? vector.missing / vector.existing : 0);
    assert.equal(plan.assessment.observedOpenCount, observed.length);
    if (vector.status === "quarantined") {
      assert.equal(plan.assessment.reason, "mass_deletion_guard");
      assert.deepEqual(plan.closingJobIds, []);
      assert.deepEqual(plan.closingExternalIds, []);
    } else {
      assert.equal(plan.assessment.reason, null);
      assert.deepEqual(plan.closingExternalIds, missingIds);
      assert.deepEqual(
        plan.closingJobIds,
        existing.filter((job) => missingIds.includes(job.externalId)).map((job) => job.id),
      );
    }
  }
  // Already-closed identities are not part of `existingOpenCount` and never close twice.
  const closedPlan = planCanonicalClosures(
    [{ id: "job-old", externalId: "old-1", status: "verified_closed" }],
    [],
  );
  assert.equal(closedPlan.assessment.existingOpenCount, 0);
  assert.deepEqual(closedPlan.closingJobIds, []);
});

test("exactly 0.5 missing ratio closes normally: 10 closures, 0 quarantine snapshots", async () => {
  const source = {
    id: "ashby:guard-half-board",
    boardId: "guard-half-board",
    provider: "ashby" as const,
    employer: "Guard Half Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("half", 20);
  await persistCanonicalSource(driver, source, open, SEED_NOW, "run-guard-half-000001");
  const result = await persistCanonicalSource(
    driver,
    source,
    open.slice(0, 10),
    RUN_NOW,
    "run-guard-half-000002",
  );
  assert.equal(result.status, "success");
  assert.equal(result.quarantineReason, undefined);
  assert.deepEqual(
    [result.observed, result.verified, result.opened, result.closed],
    [10, 10, 0, 10],
  );
  assert.equal(
    await countRows(driver, "canonical_source_snapshots", "source_id=? AND status='quarantined'", [
      source.id,
    ]),
    0,
    "exactly 0.5 must not quarantine",
  );
  assert.equal(await countRows(driver, "jobs", "source_id=? AND status='closed'", [source.id]), 10);
  assert.equal(await countRows(driver, "jobs", "source_id=? AND status='open'", [source.id]), 10);
  assert.equal(
    await countRows(driver, "job_observations", "source_id=? AND status='closed'", [source.id]),
    10,
  );
  assert.equal(
    await countRows(
      driver,
      "changes",
      "change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)",
      [source.id],
    ),
    10,
  );
  const closedRows = await driver.query<{ closed_at: string }>(
    "SELECT closed_at FROM jobs WHERE source_id=? AND status='closed' ORDER BY id",
    [source.id],
  );
  assert.deepEqual(closedRows.map((row) => row.closed_at), Array(10).fill(RUN_NOW));
  const [receipt] = await snapshotRows(driver, "run-guard-half-000002");
  assert.deepEqual(
    pick(receipt, [
      "status",
      "existing_open_count",
      "observed_open_count",
      "missing_count",
      "missing_ratio_bps",
      "quarantine_reason",
    ]),
    {
      status: "accepted",
      existing_open_count: 20,
      observed_open_count: 10,
      missing_count: 10,
      missing_ratio_bps: 5000,
      quarantine_reason: null,
    },
  );
});

test("above-boundary mass disappearance quarantines with ZERO job mutation and a truthful observed_open_count", async () => {
  const source = {
    id: "ashby:guard-mass-board",
    boardId: "guard-mass-board",
    provider: "ashby" as const,
    employer: "Guard Mass Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const open = openIdentities("mass-open", 20);
  await persistCanonicalSource(driver, source, open, SEED_NOW, "run-guard-mass-000001");

  // 9 of the 20 previous identities survive; 21 brand-new identities join the
  // payload: missing 11 / existing 20 = 0.55 > 0.5 with both minima met.
  const retained = open.slice(0, 9);
  const fresh = openIdentities("mass-new", 21);
  const observed = [...retained, ...fresh];
  const before = await dumpJobState(driver);
  const result = await persistCanonicalSource(
    driver,
    source,
    observed,
    RUN_NOW,
    "run-guard-mass-000002",
  );
  const after = await dumpJobState(driver);
  assertZeroJobMutation(before, after);

  assert.equal(result.status, "quarantined");
  assert.equal(result.quarantineReason, "mass_deletion_guard");
  assert.equal(result.error, "mass_deletion_guard: 11 of 20 previously open jobs disappeared");
  assert.equal(result.snapshotId, `run-guard-mass-000002:${source.id}`);
  assert.deepEqual(
    [result.observed, result.verified, result.opened, result.closed],
    [30, 0, 0, 0],
  );

  const [receipt] = await snapshotRows(driver, "run-guard-mass-000002");
  assert.deepEqual(
    pick(receipt, [
      "id",
      "run_id",
      "source_id",
      "provider",
      "captured_at",
      "parser_version",
      "status",
      "existing_open_count",
      "observed_open_count",
      "missing_count",
      "missing_ratio_bps",
      "fingerprint",
      "quarantine_reason",
      "board_id",
    ]),
    {
      id: `run-guard-mass-000002:${source.id}`,
      run_id: "run-guard-mass-000002",
      source_id: source.id,
      provider: "ashby",
      captured_at: RUN_NOW,
      parser_version: ATS_ADAPTER_VERSION,
      status: "quarantined",
      existing_open_count: 20,
      observed_open_count: 30, // the TRUE observed set, not the retained 9
      missing_count: 11,
      missing_ratio_bps: 5500,
      fingerprint: snapshotFingerprint(observed.map((job) => job.externalId)),
      quarantine_reason: "mass_deletion_guard",
      board_id: source.boardId,
    },
  );
  assert.deepEqual(
    await snapshotMemberCounts(driver, receipt.id as string),
    { observed: 30, missing: 11, existing: 20 },
  );

  const board = await boardSourceRow(driver, source.id);
  assert.deepEqual(
    pick(board, [
      "last_error",
      "consecutive_failures",
      "discovery_status",
      "quarantine_snapshot_id",
      "quarantine_application_id",
      "last_successful_at",
    ]),
    {
      last_error: "mass_deletion_guard: 11 of 20 previously open jobs disappeared",
      consecutive_failures: 1,
      discovery_status: "quarantined",
      quarantine_snapshot_id: `run-guard-mass-000002:${source.id}`,
      quarantine_application_id: null,
      last_successful_at: SEED_NOW,
    },
  );
  // The 21 new identities were NOT inserted: only the 20 seeded rows exist.
  assert.equal(await countRows(driver, "jobs", "source_id=?", [source.id]), 20);
  assert.equal(await countRows(driver, "jobs", "source_id=? AND status='open'", [source.id]), 20);
});

test("guard legs below their minima never quarantine: (19,11), (21,9) and (19,9) close normally", async () => {
  const vectors: Array<[number, number]> = [
    [19, 11], // leg 1 fails (19 < 20) although the ratio is 0.579
    [21, 9], // leg 2 fails (9 < 10) although 21 ≥ 20
    [19, 9],
  ];
  for (const [existingOpen, missing] of vectors) {
    const assessment = assessCanonicalSnapshot(existingOpen, existingOpen - missing);
    assert.equal(assessment.status, "accepted");
    assert.equal(assessment.reason, null);
    assert.equal(assessment.missingCount, missing);
    assert.equal(assessment.missingRatio, missing / existingOpen);

    const tag = `leg-${existingOpen}-${missing}`;
    const source = {
      id: `ashby:${tag}`,
      boardId: tag,
      provider: "ashby" as const,
      employer: `Guard Leg Fixture Employer ${tag}`,
    };
    await seedBoardSource(driver, source);
    const open = openIdentities(`${tag}-open`, existingOpen);
    await persistCanonicalSource(driver, source, open, SEED_NOW, `run-${tag}-000001`);
    const result = await persistCanonicalSource(
      driver,
      source,
      open.slice(0, existingOpen - missing),
      RUN_NOW,
      `run-${tag}-000002`,
    );
    assert.equal(result.status, "success", `(${existingOpen}, ${missing}) must close normally`);
    assert.equal(result.closed, missing);
    assert.equal(result.opened, 0);
    assert.equal(
      await countRows(
        driver,
        "canonical_source_snapshots",
        "source_id=? AND status='quarantined'",
        [source.id],
      ),
      0,
    );
    assert.equal(
      await countRows(driver, "jobs", "source_id=? AND status='closed'", [source.id]),
      missing,
    );
    assert.equal(
      await countRows(driver, "jobs", "source_id=? AND status='open'", [source.id]),
      existingOpen - missing,
    );
    assert.equal(
      await countRows(driver, "job_observations", "source_id=? AND status='closed'", [source.id]),
      missing,
    );
    assert.equal(
      await countRows(
        driver,
        "changes",
        "change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)",
        [source.id],
      ),
      missing,
    );
    const closedRows = await driver.query<{ closed_at: string }>(
      "SELECT closed_at FROM jobs WHERE source_id=? AND status='closed' ORDER BY id",
      [source.id],
    );
    assert.deepEqual(closedRows.map((row) => row.closed_at), Array(missing).fill(RUN_NOW));
  }
});

test("null observations close nothing; a partial paginated fetch ends in bookkeeping with zero closures", async () => {
  const sourceId = "smartrecruiters:partial-board";
  const existing = openIdentities("partial", 20).map((job, index) => ({
    id: `job-partial-${index}`,
    provider: "smartrecruiters" as const,
    sourceId,
    externalId: job.externalId,
    status: "verified_open",
  }));
  // The verbatim null guard: `null` means failed/incomplete, absence is not inferable.
  assert.deepEqual(
    jobsToCloseAfterFetch(existing, { provider: "smartrecruiters", sourceId }, null),
    [],
  );
  // …which is load-bearing: a partial list of 1 would otherwise imply 19 closures,
  // so callers must never hand partial data to the planner (they route the
  // failure to `persistCanonicalFailure` instead).
  assert.equal(
    jobsToCloseAfterFetch(existing, { provider: "smartrecruiters", sourceId }, ["partial-0"]).length,
    19,
  );

  const source = {
    id: sourceId,
    boardId: "partialboard",
    provider: "smartrecruiters" as const,
    employer: "Partial Fetch Fixture Employer",
  };
  await seedBoardSource(driver, source);
  await persistCanonicalSource(driver, source, openIdentities("partial", 20), SEED_NOW, "run-partial-000001");
  const before = await dumpJobState(driver);
  const boardBefore = await boardSourceRow(driver, source.id);

  // The REAL paged adapter: page 1 serves one posting, the page-2 request fails.
  const listItem = {
    id: "sr-partial-1",
    uuid: "11111111-2222-4333-8444-555555555555",
    name: "Clinical Nurse",
    company: { identifier: "partialboard" },
    releasedDate: "2026-09-01",
    location: { country: "us", fullLocation: "Miami, FL, United States" },
    visibility: "PUBLIC",
    ref: "https://api.smartrecruiters.com/v1/companies/partialboard/postings/sr-partial-1",
    active: true,
  };
  const calls: string[] = [];
  const fetcher = (async (input: FetchInput) => {
    const url = requestUrl(input);
    calls.push(url);
    if (url.includes("offset=0")) {
      return new Response(
        JSON.stringify({ offset: 0, limit: 100, totalFound: 2, content: [listItem] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("", { status: 500 });
  }) as typeof fetch;

  let failure: Error | null = null;
  try {
    await fetchCanonicalBoard("smartrecruiters", source.boardId, fetcher);
  } catch (error) {
    failure = error as Error;
  }
  assert.ok(failure, "the page-2 failure must abort the fetch");
  assert.match(failure.message, /returned an incomplete payload: list page 2 returned 500/);
  assert.equal(calls.length, 4, "page 1 once, then the page-2 request retried 3 times");

  const result = await persistCanonicalFailure(
    driver,
    source,
    RUN_NOW,
    "run-partial-000002",
    failure,
  );
  const after = await dumpJobState(driver);
  assertZeroJobMutation(before, after);
  assert.equal(result.closed, 0, "partial data must never close anything");
  assert.equal(result.opened, 0);
  assert.equal(result.verified, 0);

  const rows = await driver.query<Record<string, unknown>>(
    "SELECT status, closed_at FROM jobs WHERE source_id=? ORDER BY external_id",
    [source.id],
  );
  assert.equal(rows.length, 20);
  for (const row of rows) {
    assert.deepEqual(row, { status: "open", closed_at: null });
  }
  assert.equal(
    await countRows(
      driver,
      "changes",
      "change_type='job_closed' AND entity_id IN (SELECT id FROM jobs WHERE source_id=?)",
      [source.id],
    ),
    0,
  );
  const boardAfter = await boardSourceRow(driver, source.id);
  assert.equal(boardAfter.last_successful_at, boardBefore.last_successful_at);
  assert.equal(boardAfter.last_attempted_at, RUN_NOW);
  assert.equal(boardAfter.consecutive_failures, 1);
  assert.equal(boardAfter.last_error, failure.message.slice(0, 500));
});
