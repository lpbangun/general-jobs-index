// Refresh-store integration tests against a REAL D1 (miniflare) through the
// driver seam: the open path — one jobs row + observation + job_opened event,
// field-for-field fidelity with the ported normalizer, employer-level sector
// denormalization, honest geography labels, and material-update events.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { normalizeProvider, type NormalizedJob } from "../src/lib/ats-adapters";
import { persistCanonicalSource } from "../src/lib/canonical-refresh-store";
import { changeEventId } from "../src/lib/ingestion-core";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase, type TestDatabase } from "./helpers/d1";
import { readFixtureJson } from "./helpers/fixtures";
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

const OPEN_SOURCE = {
  id: "ashby:open-board",
  boardId: "open-board",
  provider: "ashby" as const,
  employer: "Open Fixture Employer",
  sector: "Healthcare",
};

test("a complete payload with a new job writes one jobs row, one observation and one job_opened event", async () => {
  const now = "2026-09-23T10:00:00.000Z";
  const refreshRunId = "run-open-000001";
  await seedBoardSource(driver, OPEN_SOURCE);
  const job = normalizedJob("open-1");

  const result = await persistCanonicalSource(driver, OPEN_SOURCE, [job], now, refreshRunId);
  assert.deepEqual(result, {
    sourceId: OPEN_SOURCE.id,
    boardId: OPEN_SOURCE.boardId,
    provider: "ashby",
    status: "success",
    snapshotId: `${refreshRunId}:${OPEN_SOURCE.id}`,
    observed: 1,
    verified: 1,
    opened: 1,
    closed: 0,
  });

  const jobs = await driver.query<Record<string, unknown>>(
    "SELECT * FROM jobs WHERE source_id=?",
    [OPEN_SOURCE.id],
  );
  assert.equal(jobs.length, 1);
  const row = jobs[0];
  assert.equal(row.status, "open");
  assert.equal(row.closed_at, null);
  assert.equal(row.first_seen_at, now);
  assert.equal(row.last_seen_at, now);
  assert.equal(row.last_verified_at, now);
  assert.equal(row.snapshot_run_id, refreshRunId);
  assert.equal(row.board_id, OPEN_SOURCE.boardId);
  assert.equal(row.sector, "Healthcare");
  assert.equal(row.apply_url, job.canonicalUrl);
  assert.equal(row.evidence_url, job.canonicalUrl);
  assert.equal(row.raw_url, job.canonicalUrl);
  assert.equal(row.parser_version, "1.0");
  assert.equal(row.discovery_channel, "public_ats");
  assert.equal(row.geography_status, "remote_us");

  const observations = await driver.query<Record<string, unknown>>(
    "SELECT * FROM job_observations WHERE source_id=?",
    [OPEN_SOURCE.id],
  );
  assert.equal(observations.length, 1);
  assert.equal(observations[0].job_id, row.id);
  assert.equal(observations[0].status, "open");
  assert.equal(observations[0].match_method, "new");
  assert.equal(observations[0].snapshot_run_id, refreshRunId);

  const changes = await driver.query<Record<string, unknown>>(
    "SELECT * FROM changes WHERE entity_id=?",
    [row.id],
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0].entity_type, "job");
  assert.equal(changes[0].change_type, "job_opened");
  assert.equal(changes[0].title, `${job.title} opened`);
  assert.equal(changes[0].description, "Canonical ashby posting verified open.");
  assert.equal(changes[0].occurred_at, now);
  assert.equal(changes[0].source_url, job.canonicalUrl);
  assert.equal(changes[0].id, changeEventId("open", String(row.id), refreshRunId));

  const snapshots = await driver.query<Record<string, unknown>>(
    "SELECT * FROM canonical_source_snapshots WHERE run_id=?",
    [refreshRunId],
  );
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].status, "accepted");
  assert.equal(snapshots[0].existing_open_count, 0);
  assert.equal(snapshots[0].observed_open_count, 1);
  assert.equal(snapshots[0].missing_count, 0);
  assert.equal(snapshots[0].missing_ratio_bps, 0);
  assert.equal(snapshots[0].quarantine_reason, null);

  // A second identical run re-observes without opening a second row or event.
  const repeat = await persistCanonicalSource(
    driver,
    OPEN_SOURCE,
    [job],
    "2026-09-23T11:00:00.000Z",
    "run-open-000002",
  );
  assert.equal(repeat.opened, 0);
  assert.equal(await countRows(driver, "jobs", "source_id=?", [OPEN_SOURCE.id]), 1);
  assert.equal(
    await countRows(driver, "job_observations", "source_id=?", [OPEN_SOURCE.id]),
    1,
  );
  assert.equal(await countRows(driver, "changes", "entity_id=?", [row.id]), 1);
  const [reread] = await driver.query<Record<string, unknown>>(
    "SELECT id, first_seen_at, last_verified_at FROM jobs WHERE id=?",
    [row.id],
  );
  assert.equal(reread.id, row.id, "stable id drifted on re-observation");
  assert.equal(reread.first_seen_at, now);
  assert.equal(reread.last_verified_at, "2026-09-23T11:00:00.000Z");
});

test("stored fields equal the ported normalizer output field-for-field", async () => {
  const source = {
    id: "ashby:fidelity-board",
    boardId: "fidelity-board",
    provider: "ashby" as const,
    employer: "Fidelity Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const payload = readFixtureJson("providers/ashby.json");
  const normalized = normalizeProvider("ashby", payload, source.boardId);
  assert.ok(normalized.length >= 2, "ashby fixture must normalize to >= 2 kept jobs");

  const now = "2026-09-23T12:00:00.000Z";
  await persistCanonicalSource(driver, source, normalized, now, "run-fidelity-000001");

  for (const job of normalized) {
    const [stored] = await driver.query<Record<string, unknown>>(
      "SELECT * FROM jobs WHERE provider=? AND source_id=? AND external_id=?",
      [source.provider, source.id, job.externalId],
    );
    assert.ok(stored, `job ${job.externalId} missing`);
    assert.deepEqual(
      {
        external_id: stored.external_id,
        title: stored.title,
        summary: stored.summary,
        description: stored.description,
        location: stored.location,
        remote_status: stored.remote_status,
        employment_type: stored.employment_type,
        compensation: stored.compensation,
        role_family: stored.role_family,
        canonical_url: stored.canonical_url,
        published_at: stored.published_at,
      },
      {
        external_id: job.externalId,
        title: job.title,
        summary: job.summary,
        description: job.description,
        location: job.location,
        remote_status: job.remoteStatus,
        employment_type: job.employmentType,
        compensation: job.compensation,
        role_family: job.roleFamily,
        canonical_url: job.canonicalUrl,
        published_at: job.publishedAt,
      },
      `stored row drifted from the ported normalizer for ${job.externalId}`,
    );
    assert.equal(stored.status, "open");
    assert.equal(stored.closed_at, null);
  }
});

test("the employer sector is denormalized onto job rows and geography labels follow the gate", async () => {
  const source = {
    id: "greenhouse:sector-board",
    boardId: "sector-board",
    provider: "greenhouse" as const,
    employer: "Sector Fixture Employer",
    sector: "Logistics & Mobility",
  };
  await seedBoardSource(driver, source);
  const payload = readFixtureJson("providers/greenhouse.json");
  const normalized = normalizeProvider("greenhouse", payload, source.boardId);
  const bare = normalizedJob("bare-remote", {
    title: "Warehouse Associate",
    location: "Remote",
    remoteStatus: "Remote",
  });
  const onsite = normalizedJob("onsite-us", {
    title: "Forklift Operator",
    location: "Denver, CO",
    remoteStatus: "On-site",
  });

  await persistCanonicalSource(
    driver,
    source,
    [...normalized, bare, onsite],
    "2026-09-23T13:00:00.000Z",
    "run-sector-000001",
  );

  const rows = await driver.query<Record<string, unknown>>(
    "SELECT external_id, sector, geography_status FROM jobs WHERE source_id=? ORDER BY external_id",
    [source.id],
  );
  assert.equal(rows.length, normalized.length + 2);
  for (const row of rows) {
    assert.equal(row.sector, "Logistics & Mobility", `sector drifted for ${row.external_id}`);
    assert.ok(
      ["us_location", "remote_us", "remote_unspecified_global"].includes(
        String(row.geography_status),
      ),
      `geography_status ${String(row.geography_status)} outside the enum`,
    );
  }
  const byId = new Map(rows.map((row) => [row.external_id, row.geography_status]));
  // Explicit US evidence in the location (city list) => us_location.
  assert.equal(byId.get("bare-remote"), "remote_unspecified_global");
  assert.equal(byId.get("onsite-us"), "us_location");
  // The greenhouse fixture: `Austin, TX` (non-remote) vs a bare `Remote`.
  assert.equal(byId.get("7001"), "us_location");
  assert.equal(byId.get("7002"), "remote_unspecified_global");
  assert.equal(normalized.length, 2);
});

test("material updates emit exactly one job_updated and never touch identity", async () => {
  const source = {
    id: "lever:update-board",
    boardId: "update-board",
    provider: "lever" as const,
    employer: "Update Fixture Employer",
  };
  await seedBoardSource(driver, source);
  const job = normalizedJob("update-1");
  const first = await persistCanonicalSource(
    driver,
    source,
    [job],
    "2026-09-23T14:00:00.000Z",
    "run-update-000001",
  );
  const [opened] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM jobs WHERE source_id=?",
    [source.id],
  );

  // Title-only drift: exactly one job_updated naming `title`.
  await persistCanonicalSource(
    driver,
    source,
    [{ ...job, title: "Clinical Nurse Manager (updated)" }],
    "2026-09-23T15:00:00.000Z",
    "run-update-000002",
  );
  const updated = await driver.query<Record<string, unknown>>(
    "SELECT * FROM changes WHERE entity_id=? AND change_type='job_updated'",
    [opened.id],
  );
  assert.equal(updated.length, 1);
  assert.equal(updated[0].title, "Clinical Nurse Manager (updated) updated");
  assert.equal(updated[0].description, "Material fields changed: title.");
  assert.equal(updated[0].occurred_at, "2026-09-23T15:00:00.000Z");

  // A payload that only omits the body (no material drift) emits nothing.
  await persistCanonicalSource(
    driver,
    source,
    [{ ...job, title: "Clinical Nurse Manager (updated)", description: "", publishedAt: null }],
    "2026-09-23T16:00:00.000Z",
    "run-update-000003",
  );
  assert.equal(
    await countRows(driver, "changes", "entity_id=? AND change_type='job_updated'", [opened.id]),
    1,
    "an omitted posting body must not count as a material update",
  );

  const [reread] = await driver.query<Record<string, unknown>>("SELECT * FROM jobs WHERE id=?", [
    opened.id,
  ]);
  assert.equal(reread.id, opened.id);
  assert.equal(reread.first_seen_at, opened.first_seen_at);
  assert.equal(reread.published_at, opened.published_at, "published_at must be preserved");
  assert.equal(reread.description, opened.description, "the stored body must be retained");
  assert.equal(reread.title, "Clinical Nurse Manager (updated)");
  assert.equal(first.opened, 1);
  assert.equal(first.closed, 0);
});

test("an invalid run timestamp is refused before any write", async () => {
  const source = {
    id: "ashby:clock-board",
    boardId: "clock-board",
    provider: "ashby" as const,
    employer: "Clock Fixture Employer",
  };
  await seedBoardSource(driver, source);
  await assert.rejects(
    persistCanonicalSource(driver, source, [normalizedJob("clock-1")], "not-a-date", "run-clock-000001"),
    /Refresh time must be ISO-8601\./,
  );
  assert.equal(await countRows(driver, "jobs", "source_id=?", [source.id]), 0);
  assert.equal(await countRows(driver, "canonical_source_snapshots", "source_id=?", [source.id]), 0);
});
