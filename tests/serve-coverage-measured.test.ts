import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { storeEmployerSizeEvidence } from "../src/discovery/operations";
import { readCoverage, readCurrentVerifiedOpenJobIds } from "../src/serve/coverage";
import { FIXTURE_CORPUS_TIME } from "./helpers/serve";
import { createServeFixture, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;

before(async () => { fixture = await createServeFixture(); });
after(async () => { await fixture.dispose(); });

test("coverage separates fresh open, stale open and retained closed populations", async () => {
  const response = await fixture.call("/api/v1/coverage");
  assert.equal(response.status, 200);
  const data = response.json<{ data: {
    verified_open: { total: number; fresh: number; stale: number; closed: number };
    launch_cohort: { verified_open: number; total_rows: number };
    net_new_cohort: { verified_open: number; total_rows: number; employers: number };
    unattributed_cohort: { verified_open: number; total_rows: number; employers: number };
    job_sector_taxonomy: string[];
    verified_open_sector_basis: string;
  } }>().data;
  assert.equal(data.verified_open.total, data.verified_open.fresh + data.verified_open.stale);
  assert.equal(data.job_sector_taxonomy.length, 20);
  assert.equal(data.verified_open_sector_basis, "stable_job_row_sector_taxonomy_v1");
  const [launchRegistry] = await fixture.driver.query<{ count: number }>(
    "SELECT COUNT(*) AS count FROM discovery_launch_registry",
  );
  assert.equal(Number(launchRegistry?.count), 127, "net-new attribution compares against the full round-zero 127-entry registry");
  assert.ok(data.verified_open.fresh > 0, "fixture boards have complete successful snapshots");
  assert.ok(data.verified_open.closed > 0, "confirmed closes remain separately counted");
  assert.equal(data.launch_cohort.verified_open, 0, "fixture-only boards are not falsely attributed to the launch registry");
  assert.equal(data.net_new_cohort.verified_open, 0, "no net-new admission receipt exists in this fixture");
  assert.equal(data.net_new_cohort.total_rows, 0);
  assert.equal(data.unattributed_cohort.verified_open, data.verified_open.fresh,
    "fixture boards without a launch or net-new admission receipt remain explicitly unattributed");
});

test("current verified-open reconciles a bounded successful window and excludes failed, quarantined, retired, disabled and unverified boards", async () => {
  const measuredAt = FIXTURE_CORPUS_TIME;
  for (let index = 0; index < 6; index += 1) {
    const boardId = `coverage-negative-${index}`;
    await fixture.driver.run(
      `INSERT INTO board_sources
         (id, provider, board_id, employer, domain, review_status, enabled, discovery_status,
          last_successful_at, last_attempted_at)
       VALUES (?, 'greenhouse', ?, ?, ?, 'approved', 1, 'active', ?, ?)`,
      [`coverage-board-${index}`, boardId, `Coverage Fixture ${index}`, `coverage-${index}.example`, measuredAt, measuredAt],
    );
    await fixture.driver.run(
      `INSERT INTO jobs (id, external_id, provider, source_id, board_id, title, canonical_url, status, last_verified_at)
       VALUES (?, ?, 'greenhouse', 'coverage-fixture', ?, ?, ?, 'open', ?)`,
      [`coverage-job-${index}`, `coverage-ext-${index}`, boardId, `Coverage Job ${index}`,
        `https://coverage-${index}.example/jobs/${index}`, measuredAt],
    );
  }
  const initial = await readCoverage(fixture.driver, measuredAt, measuredAt);
  const boards = await fixture.driver.query<{ provider: string; board_id: string; id: string }>(
    `SELECT board_sources.provider, board_sources.board_id, MIN(jobs.id) AS id
     FROM jobs JOIN board_sources
       ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE jobs.status='open' AND board_sources.board_id LIKE 'coverage-negative-%'
     GROUP BY board_sources.provider, board_sources.board_id ORDER BY board_sources.board_id`,
  );
  assert.equal(boards.length, 6, "each negative board state has an independent open-job fixture");
  const [old, failed, quarantined, retired, unverified, disabled] = boards;
  await fixture.driver.run(
    `UPDATE board_sources SET last_successful_at='2025-01-01T00:00:00.000Z',
       last_attempted_at='2025-01-01T00:00:00.000Z', last_error=NULL
     WHERE provider=? AND board_id=?`, [old!.provider, old!.board_id],
  );
  await fixture.driver.run(
    "UPDATE jobs SET last_verified_at='2025-01-01T00:00:00.000Z' WHERE id=?", [old!.id],
  );
  await fixture.driver.run(
    `UPDATE board_sources SET last_attempted_at='2026-09-20T11:01:00.000Z', last_error='fixture failed attempt'
     WHERE provider=? AND board_id=?`, [failed!.provider, failed!.board_id],
  );
  await fixture.driver.run(
    "UPDATE board_sources SET discovery_status='quarantined' WHERE provider=? AND board_id=?",
    [quarantined!.provider, quarantined!.board_id],
  );
  await fixture.driver.run(
    "UPDATE board_sources SET review_status='retired' WHERE provider=? AND board_id=?",
    [retired!.provider, retired!.board_id],
  );
  await fixture.driver.run(
    "UPDATE board_sources SET last_successful_at=NULL WHERE provider=? AND board_id=?",
    [unverified!.provider, unverified!.board_id],
  );
  await fixture.driver.run(
    "UPDATE board_sources SET enabled=0 WHERE provider=? AND board_id=?",
    [disabled!.provider, disabled!.board_id],
  );
  const result = await readCoverage(fixture.driver, measuredAt, measuredAt);
  assert.equal(result.coverage.verified_open.total, initial.coverage.verified_open.total,
    "legacy all-open-row population is preserved");
  assert.equal(result.coverage.verified_open.closed, initial.coverage.verified_open.closed,
    "closed-row population is preserved");
  assert.ok(result.coverage.verified_open.fresh < initial.coverage.verified_open.fresh,
    "old, failed, quarantined, retired, disabled and unverified evidence is excluded");
  assert.equal(result.coverage.verified_open.total,
    result.coverage.verified_open.fresh + result.coverage.verified_open.stale,
    "fresh and stale partition every open row exactly once");
  const excludedIds = boards.map((board) => board.id);
  assert.deepEqual([...await readCurrentVerifiedOpenJobIds(fixture.driver, excludedIds, measuredAt)], [],
    "home row annotations use the same current-verification predicate");
});

test("employer size buckets require full source-receipt provenance and never infer small/large", async () => {
  const boards = await fixture.driver.query<{ domain: string; source_id: string; last_successful_at: string | null }>(
    `SELECT board_sources.domain, jobs.source_id, board_sources.last_successful_at
     FROM jobs JOIN board_sources
       ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id
     WHERE jobs.status='open' AND board_sources.last_successful_at IS NOT NULL
       AND jobs.last_verified_at >= board_sources.last_successful_at
     GROUP BY board_sources.domain ORDER BY board_sources.domain LIMIT 2`,
  );
  assert.equal(boards.length, 2);
  const [receipt] = await fixture.driver.query<{ receipt_sha256: string }>(
    "SELECT receipt_sha256 FROM discovery_source_receipts WHERE source_id='remoteok-api'",
  );
  assert.ok(receipt?.receipt_sha256);
  const [small, large] = boards;
  await storeEmployerSizeEvidence(fixture.driver, {
    evidence_id: "size-small-fixture",
    employer_domain: small!.domain,
    evidence_url: "https://remoteok.com/company/about",
    source_id: "remoteok-api",
    evidence_kind: "directory",
    headcount_max: 50,
    source_text: "Employer profile states 42 employees.",
    receipt_sha256: receipt.receipt_sha256,
    observed_at: "2026-09-20T10:30:00.000Z",
  });
  await storeEmployerSizeEvidence(fixture.driver, {
    evidence_id: "size-large-fixture",
    employer_domain: large!.domain,
    evidence_url: "https://remoteok.com/company/about-large",
    source_id: "remoteok-api",
    evidence_kind: "directory",
    headcount_min: 500,
    source_text: "Employer profile states more than 500 employees.",
    receipt_sha256: receipt.receipt_sha256,
    observed_at: "2026-09-20T10:30:00.000Z",
  });
  await assert.rejects(storeEmployerSizeEvidence(fixture.driver, {
    evidence_id: "size-guess-fixture",
    employer_domain: "guessed.example",
    evidence_url: "https://remoteok.com/company/guess",
    source_id: "remoteok-api",
    evidence_kind: "directory",
    headcount_max: 50,
    source_text: "Not reviewed.",
    receipt_sha256: "0".repeat(64),
    observed_at: "2026-09-20T12:00:00.000Z",
  }), /matching complete public-page receipt/);
  const response = await fixture.call("/api/v1/coverage");
  const buckets = response.json<{ data: { employer_size: Record<string, { jobs: number; employers: number; evidence: Array<{
    employer_domain: string; source_id: string; evidence_url: string; observed_at: string;
    headcount_min: number | null; headcount_max: number | null; receipt_sha256: string;
  }> }> } }>().data.employer_size;
  assert.ok(buckets.small.jobs > 0 && buckets.small.employers > 0);
  assert.ok(buckets.large.jobs > 0 && buckets.large.employers > 0);
  assert.ok(buckets.unknown.jobs > 0, "unmatched employers remain unknown");
  assert.ok(buckets.small.evidence.some((evidence) => evidence.source_id === "remoteok-api"
    && evidence.evidence_url === "https://remoteok.com/company/about"
    && evidence.observed_at === "2026-09-20T10:30:00.000Z"
    && evidence.headcount_max === 50 && /^[a-f0-9]{64}$/.test(evidence.receipt_sha256)));
  assert.ok(buckets.large.evidence.some((evidence) => evidence.source_id === "remoteok-api"
    && evidence.evidence_url === "https://remoteok.com/company/about-large"
    && evidence.headcount_min === 500));
  assert.ok(Array.isArray(buckets.unknown.evidence));
});
