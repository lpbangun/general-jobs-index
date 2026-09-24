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
// VAL-CROSS-005 (appended): the same job read through search, detail and the
// published exports carries identical identity/status/provenance/freshness
// fields — for an open row and for a confirmed-closed row after a close+publish.
//
// Subtests are named as the contract's evidence lines name them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_RATE_LIMIT, GEOGRAPHY_LABEL, permissionGaps } from "../manifest/schema";
import { admitLead } from "../src/discovery/leads";
import {
  applyReviewRecords,
  emptyPermissionBlock,
  type ManifestEntry,
  type ReviewRecord,
} from "../src/discovery/manifest";
import { promoteSignal } from "../src/discovery/promotions";
import { indexSourceReceipts } from "../src/discovery/sources";
import { persistPromotions, persistSignals } from "../src/discovery/signals-store";
import { runIngestCycle } from "../src/ingest/run";
import { readChangeFeed } from "../src/lib/change-feed";
import { planCanonicalClosures } from "../src/lib/ingestion-core";
import { REPO_ROOT } from "../src/publish/paths";
import { createTestDatabase } from "../tests/helpers/d1";
import { loadFixtureSources } from "../tests/helpers/discovery";
import { readFixtureJson } from "../tests/helpers/fixtures";
import { createPublishFixture } from "../tests/helpers/publish";
import {
  clockAt,
  countRows,
  createStubFetcher,
  fixtureJsonResponse,
  manifestFixture,
  rows,
} from "../tests/helpers/ingest";
import { assertZeroJobMutation, dumpJobState } from "../tests/helpers/lifecycle";
import type { SearchPage } from "../tests/helpers/serve";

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

// ---------------------------------------------------------------------------
// VAL-CROSS-005: identity consistency across search, detail, and exports
// ---------------------------------------------------------------------------

type CrossRow = Record<string, unknown>;

const CROSS_FIELDS = [
  "id",
  "provider",
  "board_id",
  "canonical_url",
  "evidence_url",
  "parser_version",
  "snapshot_run_id",
  "last_verified_at",
  "status",
  "closed_at",
] as const;

function crossProjection(row: CrossRow): CrossRow {
  const picked: CrossRow = {};
  for (const field of CROSS_FIELDS) picked[field] = row[field] ?? null;
  return picked;
}

test("VAL-CROSS-005 identity consistency across search, detail, and exports", async (t) => {
  const fixture = await createPublishFixture();
  try {
    await fixture.publish();
    const exported = new Map<string, CrossRow>();
    for (const line of (await fixture.readText(fixture.paths.jobsExport)).split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line) as CrossRow;
      exported.set(String(row.id), row);
    }

    // Walk the search surface to exhaustion, exactly like a client would.
    const searchRows = new Map<string, CrossRow>();
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const query = `/api/v1/search?status=all&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const response = await fixture.call(query);
      assert.equal(response.status, 200);
      const body = response.json<{ data: CrossRow[]; page: { next_cursor: string | null } }>();
      for (const row of body.data) searchRows.set(String(row.id), row);
      cursor = body.page.next_cursor;
      if (!cursor) break;
    }
    assert.deepEqual([...searchRows.keys()].sort(), [...exported.keys()].sort());

    await t.test("identity fields identical across search/detail/exports (open)", async () => {
      const id = [...exported.keys()].find((candidate) => exported.get(candidate)?.status === "open");
      assert.ok(id, "no open row to compare");
      const search = crossProjection(searchRows.get(id) as CrossRow);
      const detail = crossProjection(
        (await fixture.call(`/api/v1/jobs/${encodeURIComponent(id)}`)).json<{ data: CrossRow }>().data,
      );
      const file = crossProjection(exported.get(id) as CrossRow);
      assert.deepEqual(detail, search, `detail drifted from search for ${id}`);
      assert.deepEqual(file, search, `the export drifted from search for ${id}`);
      assert.ok(String(file.provider).length > 0);
      assert.ok(String(file.board_id).length > 0);
      assert.ok(String(file.snapshot_run_id).length > 0);
      assert.ok(String(file.last_verified_at).length > 0);
    });

    await t.test("identity fields identical across search/detail/exports (closed after close+publish)", async () => {
      const id = [...exported.keys()].find((candidate) => exported.get(candidate)?.status === "closed");
      assert.ok(id, "the fixture lifecycle must have confirmed a close");
      const search = crossProjection(searchRows.get(id) as CrossRow);
      const detail = crossProjection(
        (await fixture.call(`/api/v1/jobs/${encodeURIComponent(id)}`)).json<{ data: CrossRow }>().data,
      );
      const file = crossProjection(exported.get(id) as CrossRow);
      assert.equal(search.status, "closed");
      assert.notEqual(search.closed_at, null);
      assert.deepEqual(detail, search, `detail drifted from search for ${id}`);
      assert.deepEqual(file, search, `the export drifted from search for ${id}`);
    });
  } finally {
    await fixture.dispose();
  }
});

// ---------------------------------------------------------------------------
// VAL-CROSS-002: the full pipeline on one fixture cohort —
// hiring-evidence lead → permission receipt → approved manifest entry →
// FULL-board ingest → FTS search → /api/v1/changes → publish → exports with
// provenance, plus the step-9 geography accounting (`excluded_non_us`).
//
// VAL-CROSS-003 (appended): a PENDING board is accounted for in the manifest
// and in /coverage, is never fetched, is never receipted and is never
// searchable.
// ---------------------------------------------------------------------------

const CROSS_BOARD = "cross-health";
const CROSS_EMPLOYER = "Cross Health";
const CROSS_DOMAIN = "cross-health.test";
/** The cleared fixture source whose receipt the lead is admitted through. */
const CROSS_SOURCE_ID = "fixture-cleared-index";
const CROSS_RUN_KEY = "cross:2026-09-24:1";
const CROSS_AT = "2026-09-24T09:00:00.000Z";
const CROSS_REVIEWED_AT = "2026-09-22T00:00:00.000Z";
const CROSS_PAYLOAD = "boards/cross-pipeline-cycle-1.json";
const REFERRED_URL = `https://job-boards.greenhouse.io/${CROSS_BOARD}/jobs/8101`;
const CROSS_VALIDATOR = fileURLToPath(new URL("../manifest/validate.mjs", import.meta.url));

/** The PENDING entry the lead pool produced: no committed resolution (VAL-MAN-014). */
function pendingCrossEntry(): ManifestEntry {
  return {
    employer: CROSS_EMPLOYER,
    domain: CROSS_DOMAIN,
    sector: "healthcare",
    sector_basis: "reviewed",
    careers_url: `https://job-boards.greenhouse.io/${CROSS_BOARD}`,
    provider: null,
    board_id: null,
    geography: GEOGRAPHY_LABEL,
    permission: emptyPermissionBlock(),
    redistribution: "metadata_only",
    rate_limit: { ...DEFAULT_RATE_LIMIT },
    review_status: "pending",
    discovery: { kind: "cleared_index", evidence_url: REFERRED_URL, source_id: CROSS_SOURCE_ID },
    last_fetched_at: null,
    last_status: null,
  };
}

/** The reviewer's entry-level receipt that moves the entry pending → approved. */
function crossReviewRecord(): ReviewRecord {
  return {
    provider: "greenhouse",
    board_id: CROSS_BOARD,
    employer: CROSS_EMPLOYER,
    domain: CROSS_DOMAIN,
    sector: "healthcare",
    sector_basis: "reviewed",
    permission: {
      access_mode: "public_page",
      robots_url: "https://boards-api.greenhouse.io/robots.txt",
      terms_url: "https://www.greenhouse.io/terms",
      reviewed_by: "cohort-reviewer",
      reviewed_at: CROSS_REVIEWED_AT,
    },
    redistribution: "attribution",
    rate_limit: { ...DEFAULT_RATE_LIMIT },
    review_status: "approved",
    evidence: [
      "GET https://boards-api.greenhouse.io/v1/boards/cross-health/jobs?content=true → 200 application/json (public board API, no login)",
      "GET https://job-boards.greenhouse.io/cross-health → 200 (public job board)",
      "robots.txt reviewed: no restriction on the public board API path",
    ],
    notes: "Fixture cohort review for the cross-flow (cross-pipeline cycle 1).",
  };
}

type CrossJobRow = {
  id: string;
  externalId: string;
  canonicalUrl: string;
  evidenceUrl: string;
  provider: string;
  boardId: string;
  parserVersion: string;
  snapshotRunId: string;
  geographyStatus: string;
  sector: string;
  status: string;
  lastVerifiedAt: string;
  summary: string;
  description: string | null;
};

test("VAL-CROSS-002 full pipeline (lead → receipt → approved → ingest → search → changes → publish → exports)", async (t) => {
  const fixture = await createPublishFixture({ lifecycle: false, corpus: false });
  const scratch = mkdtempSync(join(tmpdir(), "gji-cross-manifest-"));
  const receiptsDir = join(scratch, "receipts");
  mkdirSync(receiptsDir, { recursive: true });
  const pendingPath = join(scratch, "pending.json");
  const approvedPath = join(scratch, "approved.json");
  const validate = (args: readonly string[]) =>
    spawnSync(process.execPath, [CROSS_VALIDATOR, "--receipts", receiptsDir, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });

  let entry: ManifestEntry | undefined;
  let summary: Awaited<ReturnType<typeof runIngestCycle>>["summary"];
  let jobRows: CrossJobRow[] = [];

  try {
    await t.test("1. hiring-evidence lead (a lead, never a vacancy)", async () => {
      const lead = admitLead(
        {
          source_id: CROSS_SOURCE_ID,
          employer: CROSS_EMPLOYER,
          domain: CROSS_DOMAIN,
          sector: "healthcare",
          evidence_url: REFERRED_URL,
          links: [REFERRED_URL, `https://job-boards.greenhouse.io/${CROSS_BOARD}`],
          collected_at: CROSS_AT,
        },
        indexSourceReceipts(loadFixtureSources()),
        { collectedAt: CROSS_AT },
      );
      assert.equal(lead.evidence_url, REFERRED_URL);
      assert.equal(lead.domain, CROSS_DOMAIN);
      assert.equal((await persistSignals(fixture.driver, [lead])).inserted, 1);
      assert.equal(await countRows(fixture.driver, "signals"), 1);
      assert.equal(await countRows(fixture.driver, "jobs"), 0, "a lead is never a job row");

      // lead → board promotion: a separate reviewed act with an EXACT canonical
      // role-URL match (VAL-MAN-009).
      const promotion = promoteSignal({
        lead,
        provider: "greenhouse",
        board_id: CROSS_BOARD,
        canonical_url: REFERRED_URL,
        decision: "approved",
        decided_at: CROSS_AT,
      });
      assert.equal(await persistPromotions(fixture.driver, [promotion]), 1);
      assert.equal(await countRows(fixture.driver, "promotions", "board_id=?", [CROSS_BOARD]), 1);
      assert.equal(await countRows(fixture.driver, "promotions", "signal_id=?", [lead.lead_id]), 1);
    });

    await t.test("2. permission receipt (complete, non-null, evidence recorded)", async () => {
      const pending = pendingCrossEntry();
      assert.equal(pending.review_status, "pending");
      assert.ok(
        permissionGaps(pending.permission).length > 0,
        "a pending entry must not carry a receipt yet",
      );
      writeFileSync(pendingPath, `${JSON.stringify([pending], null, 2)}\n`);
      // A pending entry is a valid manifest entry on its own (VAL-MAN-014).
      const check = validate(["--manifest", pendingPath]);
      assert.equal(check.status, 0, check.stderr || check.stdout);

      const reviewed = applyReviewRecords([pending], [crossReviewRecord()]);
      assert.deepEqual(reviewed.applied, [`board:greenhouse:${CROSS_BOARD}`]);
      assert.deepEqual(reviewed.unmatched, []);
      entry = reviewed.entries[0];
      assert.equal(entry.review_status, "approved");
      assert.deepEqual(permissionGaps(entry.permission), [], "the approval receipt is incomplete");
      assert.equal(entry.permission.reviewed_by, "cohort-reviewer");
      assert.equal(entry.permission.reviewed_at, CROSS_REVIEWED_AT);
      assert.equal(entry.provider, "greenhouse");
      assert.equal(entry.board_id, CROSS_BOARD);
    });

    await t.test("3. approved entry validates, and pending → approved is a legal transition", async () => {
      assert.ok(entry, "step 2 must produce the approved entry first");
      writeFileSync(approvedPath, `${JSON.stringify([entry], null, 2)}\n`);
      const check = validate(["--manifest", approvedPath]);
      assert.equal(check.status, 0, check.stderr || check.stdout);
      const transition = validate(["--manifest", approvedPath, "--transition", pendingPath]);
      assert.equal(transition.status, 0, transition.stderr || transition.stdout);
    });

    await t.test("4. FULL-board ingest (every eligible opening, provenance, labels)", async () => {
      assert.ok(entry, "step 2 must produce the approved entry first");
      const stub = createStubFetcher([
        { match: `v1/boards/${CROSS_BOARD}`, respond: () => fixtureJsonResponse(CROSS_PAYLOAD) },
      ]);
      const execution = await runIngestCycle({
        driver: fixture.driver,
        runKey: CROSS_RUN_KEY,
        manifestEntries: [entry],
        fetcher: stub.fetcher,
        clock: clockAt(CROSS_AT),
        logger: () => undefined,
      });
      assert.equal(execution.kind, "executed");
      summary = execution.summary;
      assert.ok(summary);
      assert.equal(summary.status, "success");
      assert.equal(summary.boards.approved, 1);
      assert.equal(summary.boards.ok, 1);
      assert.deepEqual(summary.skipped_boards, []);
      assert.equal(stub.countFor(CROSS_BOARD), 1);

      jobRows = await rows<CrossJobRow>(
        fixture.driver,
        `SELECT id, external_id AS externalId, canonical_url AS canonicalUrl,
          evidence_url AS evidenceUrl, provider, board_id AS boardId,
          parser_version AS parserVersion, snapshot_run_id AS snapshotRunId,
          geography_status AS geographyStatus, sector, status,
          last_verified_at AS lastVerifiedAt, summary, description
          FROM jobs WHERE board_id=? ORDER BY external_id`,
        [CROSS_BOARD],
      );
      // The FULL board is ingested — the referred opening is not privileged.
      assert.equal(jobRows.length, 5, "the whole board must be ingested, not only the referral");
      assert.deepEqual(
        jobRows.map((row) => row.externalId),
        ["8101", "8102", "8103", "8104", "8105"],
      );
      assert.ok(jobRows.some((row) => row.canonicalUrl === REFERRED_URL));
      assert.ok(jobRows.every((row) => row.canonicalUrl !== `https://job-boards.greenhouse.io/${CROSS_BOARD}`));
      assert.ok(jobRows.every((row) => row.provider === "greenhouse" && row.boardId === CROSS_BOARD));
      assert.ok(jobRows.every((row) => row.sector === "healthcare"));
      assert.ok(jobRows.every((row) => row.status === "open"));
      // Provenance: the posting URL is its own evidence, the parser and the run
      // are stamped, and the row was verified at the cycle instant.
      assert.ok(jobRows.every((row) => row.evidenceUrl === row.canonicalUrl));
      assert.ok(jobRows.every((row) => row.parserVersion.length > 0));
      assert.ok(jobRows.every((row) => row.snapshotRunId === CROSS_RUN_KEY));
      assert.ok(jobRows.every((row) => row.lastVerifiedAt === CROSS_AT));
      // Every stored row carries a geography label from the enum.
      assert.deepEqual(
        jobRows.map((row) => [row.externalId, row.geographyStatus]),
        [
          ["8101", "us_location"],
          ["8102", "us_location"],
          ["8103", "remote_us"],
          ["8104", "remote_unspecified_global"],
          ["8105", "us_location"],
        ],
      );
    });

    await t.test("5. FTS search hit (stemmed query, compact rows, facets, strict params)", async () => {
      assert.ok(summary);
      const search = await fixture.call("/api/v1/search?q=nursing&limit=100");
      assert.equal(search.status, 200);
      const page = search.json<SearchPage>();
      // Porter stemming: "nursing" matches the stored "Nurse" titles, and the
      // non-US Nurse posting is not in the index at all.
      assert.equal(page.page.total, 2);
      assert.deepEqual(
        page.data.map((row) => String(row.title)).sort(),
        ["Nurse Practitioner", "Registered Nurse — Night Shift"],
      );
      for (const row of page.data) {
        assert.equal(row.board_id, CROSS_BOARD);
        assert.equal(row.provider, "greenhouse");
        assert.ok(!Object.hasOwn(row, "description"), "compact rows carry no description");
        assert.ok(String(row.summary).length <= 220);
        assert.equal(row.canonical_url, row.evidence_url);
      }
      // The same rows answer the board and sector facets.
      const byBoard = await fixture.call(`/api/v1/search?board_id=${CROSS_BOARD}&limit=100`);
      assert.equal(byBoard.json<SearchPage>().page.total, 5);
      const bySector = await fixture.call("/api/v1/search?sector=healthcare&limit=100");
      assert.equal(bySector.json<SearchPage>().page.total, 5);

      // The referred opening is an ordinary row: detail serves the same identity.
      const referred = jobRows.find((row) => row.externalId === "8101");
      assert.ok(referred);
      const detail = await fixture.call(`/api/v1/jobs/${encodeURIComponent(referred.id)}`);
      assert.equal(detail.status, 200);
      const detailRow = detail.json<{ data: Record<string, unknown> }>().data;
      assert.equal(detailRow.canonical_url, REFERRED_URL);
      assert.equal(detailRow.board_id, CROSS_BOARD);
      assert.ok(!Object.hasOwn(detailRow, "description"), "detail defaults to compact");
      const full = await fixture.call(
        `/api/v1/search?q=nursing&limit=100&fields=full`,
      );
      assert.ok(
        full.json<SearchPage>().data.every((row) => Object.hasOwn(row, "description")),
        "fields=full must serve the stored description",
      );

      // The strict parameter allowlist still holds on this surface.
      const bad = await fixture.call("/api/v1/search?q=nursing&bogus=1");
      assert.equal(bad.status, 400);
      assert.equal(bad.json<{ error: { code: string } }>().error.code, "unknown_parameter");
    });

    await t.test("6. /api/v1/changes reflects the ingest", async () => {
      const call = await fixture.call("/api/v1/changes?limit=100");
      assert.equal(call.status, 200);
      const body = call.json<{
        data: Array<{ id: string; kind: string; job_id: string; occurred_at: string; source_url: string }>;
        page: { total: number; next_cursor: string | null };
      }>();
      assert.equal(body.page.total, 5);
      assert.equal(body.data.length, 5);
      assert.ok(body.data.every((event) => event.kind === "job_opened"));
      assert.ok(body.data.every((event) => event.occurred_at === CROSS_AT));
      assert.deepEqual(
        [...body.data.map((event) => event.job_id)].sort(),
        [...jobRows.map((row) => row.id)].sort(),
      );
      const ordered = body.data.map((event) => `${event.occurred_at}\u0000${event.id}`);
      assert.deepEqual(ordered, [...ordered].sort(), "the feed is not (occurred_at, id) ordered");
      assert.ok(body.data.every((event) => event.source_url.startsWith("https://job-boards.greenhouse.io/")));
    });

    await t.test("7. publish (verified counts, atomic snapshot, exports regenerated)", async () => {
      const result = await fixture.publish();
      assert.deepEqual(result.counts, { jobs: 5, open: 5, closed: 0, changes: 5 });
      assert.ok(result.fingerprint.length > 0);
      assert.deepEqual(await fixture.listSnapshotDir(), ["jobs.json"]);
      assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);
      assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);
      const meta = JSON.parse(await fixture.readText(fixture.paths.liveSnapshot)) as {
        meta: { counts: Record<string, number>; snapshot_run_id: string };
      };
      assert.deepEqual(meta.meta.counts, result.counts);
      assert.equal(meta.meta.snapshot_run_id, result.runId);
    });

    await t.test("8. exports carry provenance (identity, sextet, freshness)", async () => {
      const exported: Array<Record<string, unknown>> = [];
      for (const line of (await fixture.readText(fixture.paths.jobsExport)).split("\n")) {
        if (line) exported.push(JSON.parse(line) as Record<string, unknown>);
      }
      assert.equal(exported.length, 5);
      assert.deepEqual(
        exported.map((row) => String(row.id)).sort(),
        [...jobRows.map((row) => row.id)].sort(),
      );
      for (const row of exported) {
        assert.equal(row.provider, "greenhouse");
        assert.equal(row.board_id, CROSS_BOARD);
        assert.equal(row.sector, "healthcare");
        assert.equal(row.status, "open");
        assert.equal(row.parser_version, jobRows[0].parserVersion);
        assert.equal(row.snapshot_run_id, CROSS_RUN_KEY);
        assert.equal(row.last_verified_at, CROSS_AT);
        assert.ok(String(row.canonical_url).startsWith(`https://job-boards.greenhouse.io/${CROSS_BOARD}/jobs/`));
        assert.equal(row.evidence_url, row.canonical_url);
        // No scope source grants this fixture board attribution, so the third-
        // party description text is withheld from `exports/` (conservative
        // default) while the row itself and its provenance are published.
        assert.ok(!Object.hasOwn(row, "description"));
      }
      const changes = JSON.parse(await fixture.readText(fixture.paths.changesExport)) as {
        changes: Array<{ job_id: string; kind: string }>;
      };
      assert.equal(changes.changes.length, 5);
      assert.ok(changes.changes.every((event) => event.kind === "job_opened"));
      assert.deepEqual(
        changes.changes.map((event) => event.job_id).sort(),
        [...jobRows.map((row) => row.id)].sort(),
      );
    });

    await t.test("9. geography honesty (stored-with-label or counted excluded, none silent)", async () => {
      assert.ok(summary);
      const raw = readFixtureJson(CROSS_PAYLOAD) as { jobs: Array<{ id: number | string }> };
      const rawIds = raw.jobs.map((job) => String(job.id));
      assert.equal(rawIds.length, 7);
      const excluded = summary.excluded_non_us;
      assert.equal(excluded.total, 2);
      assert.deepEqual(excluded.by_board, { [CROSS_BOARD]: 2 });
      const [receipt] = summary.receipts;
      assert.equal(receipt.excluded_non_us, 2);
      // The run receipt JSON (ingestion_runs.metrics_json) carries the counter.
      const [run] = await rows<{ metricsJson: string }>(
        fixture.driver,
        "SELECT metrics_json AS metricsJson FROM ingestion_runs WHERE run_key=?",
        [CROSS_RUN_KEY],
      );
      const metrics = JSON.parse(run.metricsJson) as {
        excluded_non_us: { total: number; by_board: Record<string, number> };
      };
      assert.deepEqual(metrics.excluded_non_us, { total: 2, by_board: { [CROSS_BOARD]: 2 } });

      // Every raw opening is either stored (with a geography label) or counted
      // as excluded — none is silently absent.
      const storedIds = new Set(jobRows.map((row) => row.externalId));
      const storedWithLabel = jobRows.filter((row) => row.geographyStatus.length > 0).length;
      assert.equal(storedIds.size + excluded.total, rawIds.length);
      assert.equal(storedWithLabel, jobRows.length);
      assert.ok(rawIds.every((id) => storedIds.has(id) || id === "8106" || id === "8107"));
      assert.deepEqual(
        rawIds.filter((id) => !storedIds.has(id)),
        ["8106", "8107"],
        "exactly the two non-US openings are absent from the rows — and they are counted",
      );
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    await fixture.dispose();
  }
});

// ---------------------------------------------------------------------------
// VAL-CROSS-003: a PENDING board is accounted for, never ingested, never served
// ---------------------------------------------------------------------------

const PENDING_BOARD = "cross-pending";
const PENDING_DOMAIN = "cross-pending.test";

function pendingOnlyEntry(): ManifestEntry {
  return {
    employer: "Cross Pending Clinic",
    domain: PENDING_DOMAIN,
    sector: "healthcare",
    sector_basis: "reviewed",
    careers_url: `https://job-boards.greenhouse.io/${PENDING_BOARD}`,
    provider: null,
    board_id: null,
    geography: GEOGRAPHY_LABEL,
    permission: emptyPermissionBlock(),
    redistribution: "metadata_only",
    rate_limit: { ...DEFAULT_RATE_LIMIT },
    review_status: "pending",
    discovery: {
      kind: "cleared_index",
      evidence_url: `https://job-boards.greenhouse.io/${PENDING_BOARD}/jobs/9001`,
      source_id: CROSS_SOURCE_ID,
    },
    last_fetched_at: null,
    last_status: null,
  };
}

test("VAL-CROSS-003 pending board: accounted in manifest/coverage, never fetched, never searchable", async (t) => {
  const fixture = await createPublishFixture({ lifecycle: false, corpus: false });
  try {
    const approved = applyReviewRecords([pendingCrossEntry()], [crossReviewRecord()]).entries[0];
    const pending = pendingOnlyEntry();
    const stub = createStubFetcher([
      { match: `v1/boards/${CROSS_BOARD}`, respond: () => fixtureJsonResponse(CROSS_PAYLOAD) },
    ]);
    const execution = await runIngestCycle({
      driver: fixture.driver,
      runKey: "cross:2026-09-24:2",
      manifestEntries: [approved, pending],
      fetcher: stub.fetcher,
      clock: clockAt(CROSS_AT),
      logger: () => undefined,
    });
    assert.equal(execution.kind, "executed");
    const summary = execution.summary;
    assert.ok(summary);

    await t.test("the manifest accounts for the pending entry (skipped, never approved)", () => {
      assert.equal(summary.boards.approved, 1);
      assert.equal(summary.boards.skipped, 1);
      assert.deepEqual(summary.skipped_boards, [
        {
          board_id: PENDING_DOMAIN,
          employer: "Cross Pending Clinic",
          review_status: "pending",
          status: "skipped",
          reason: "not_approved",
        },
      ]);
    });

    await t.test("visible in /coverage and in the registry, with no receipt row", async () => {
      const call = await fixture.call("/api/v1/coverage");
      assert.equal(call.status, 200);
      const body = call.json<{
        data: { boards_by_review_status: Record<string, number>; distinct_boards: number };
        page: { total: number };
      }>();
      assert.equal(body.data.boards_by_review_status.approved, 1);
      assert.equal(body.data.boards_by_review_status.pending, 1);
      assert.equal(body.data.boards_by_review_status.retired, 0);
      // The three buckets sum to the manifest size — the pending entry is
      // visible, never hidden to flatter coverage (VAL-READ-026/028/029).
      assert.equal(body.page.total, 2);
      // Only the committed board counts as a distinct board (decision #45).
      assert.equal(body.data.distinct_boards, 1);

      const registry = await rows<{
        boardId: string | null;
        enabled: number;
        reviewStatus: string;
        discoveryStatus: string;
      }>(
        fixture.driver,
        `SELECT board_id AS boardId, enabled, review_status AS reviewStatus,
          discovery_status AS discoveryStatus FROM board_sources WHERE employer=?`,
        ["Cross Pending Clinic"],
      );
      assert.equal(registry.length, 1);
      assert.equal(registry[0].boardId, null);
      assert.equal(registry[0].enabled, 0);
      assert.equal(registry[0].reviewStatus, "pending");
      assert.equal(registry[0].discoveryStatus, "not_approved");
      // Never receipted: `board_runs` holds the attempted board only.
      assert.equal(await countRows(fixture.driver, "board_runs"), 1);
      assert.equal(
        await countRows(fixture.driver, "board_runs", "board_id=?", [CROSS_BOARD]),
        1,
      );
    });

    await t.test("never fetched (the fetch-stub call log names no pending URL)", () => {
      assert.equal(stub.countFor(PENDING_BOARD), 0);
      assert.equal(stub.countFor(PENDING_DOMAIN), 0);
      assert.equal(stub.calls.length, 1, `unexpected fetches: ${stub.calls.join(", ")}`);
    });

    await t.test("zero search hits for the pending board (every page)", async () => {
      const seen: Array<Record<string, unknown>> = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const query = `/api/v1/search?status=all&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        const call = await fixture.call(query);
        assert.equal(call.status, 200);
        const body = call.json<SearchPage>();
        seen.push(...body.data);
        cursor = body.page.next_cursor;
        if (!cursor) break;
      }
      assert.equal(seen.length, 5, "only the approved board's rows are searchable");
      assert.ok(seen.every((row) => row.board_id === CROSS_BOARD));
      assert.equal(
        seen.filter((row) => row.board_id === PENDING_BOARD || row.board_id === PENDING_DOMAIN).length,
        0,
      );
      // An explicit filter for the pending board answers an empty page, never rows.
      const filtered = await fixture.call(`/api/v1/search?board_id=${PENDING_BOARD}&limit=100`);
      assert.equal(filtered.status, 200);
      assert.equal(filtered.json<SearchPage>().page.total, 0);
    });
  } finally {
    await fixture.dispose();
  }
});
