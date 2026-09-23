// Refresh-store integration tests: observation history accumulates without
// mutating job identity (VAL-LIFE-008) — a second source identity matched to the
// same canonical job adds a NEW observation row pointing at the SAME jobs.id,
// per-run re-observation upserts, and `jobs.id` never moves.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { persistCanonicalSource } from "../src/lib/canonical-refresh-store";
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

const EMPLOYER = "Observations Fixture Employer";
const SOURCE_A = {
  id: "ashby:obs-board-a",
  boardId: "obs-board-a",
  provider: "ashby" as const,
  employer: EMPLOYER,
};
const SOURCE_B = {
  id: "workable:obs-board-b",
  boardId: "obs-board-b",
  provider: "workable" as const,
  employer: EMPLOYER,
};

test("a second source identity matched to the same job accumulates an observation, never a job", async () => {
  await seedBoardSource(driver, SOURCE_A);
  await seedBoardSource(driver, SOURCE_B);
  const base = normalizedJob("obs-alpha");
  const alpha = base;
  const beta = {
    ...base,
    externalId: "obs-beta",
    canonicalUrl: "https://apply.workable.com/acme/j/OBSBETA/",
  };

  const first = await persistCanonicalSource(
    driver,
    SOURCE_A,
    [alpha],
    "2026-09-23T10:00:00.000Z",
    "run-obs-000001",
  );
  assert.equal(first.opened, 1);
  const [job] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM jobs WHERE source_id=?",
    [SOURCE_A.id],
  );

  const second = await persistCanonicalSource(
    driver,
    SOURCE_B,
    [beta],
    "2026-09-23T11:00:00.000Z",
    "run-obs-000002",
  );
  assert.equal(second.opened, 0, "a matched identity must not open a second job");
  assert.equal(second.verified, 1);

  assert.equal(await countRows(driver, "jobs", "provider IN ('ashby','workable')"), 1);
  const observations = await driver.query<Record<string, unknown>>(
    "SELECT * FROM job_observations WHERE job_id=? ORDER BY provider",
    [job.id],
  );
  assert.equal(observations.length, 2);
  assert.deepEqual(
    observations.map((row) => [row.provider, row.external_id, row.match_method]),
    [
      ["ashby", "obs-alpha", "new"],
      ["workable", "obs-beta", "high_confidence"],
    ],
  );
  const [reread] = await driver.query<Record<string, unknown>>("SELECT id FROM jobs WHERE id=?", [
    job.id,
  ]);
  assert.equal(reread.id, job.id, "jobs.id moved when a second identity arrived");

  // Re-observing identity 1 upserts its own row; identity 2 keeps its clock.
  await persistCanonicalSource(
    driver,
    SOURCE_A,
    [alpha],
    "2026-09-23T12:00:00.000Z",
    "run-obs-000003",
  );
  assert.equal(await countRows(driver, "job_observations", "job_id=?", [job.id]), 2);
  const after = await driver.query<Record<string, unknown>>(
    "SELECT provider, external_id, last_seen_at, last_verified_at FROM job_observations WHERE job_id=? ORDER BY provider",
    [job.id],
  );
  assert.deepEqual(
    after.map((row) => [row.provider, row.last_seen_at, row.last_verified_at]),
    [
      ["ashby", "2026-09-23T12:00:00.000Z", "2026-09-23T12:00:00.000Z"],
      ["workable", "2026-09-23T11:00:00.000Z", "2026-09-23T11:00:00.000Z"],
    ],
  );
  assert.equal(await countRows(driver, "jobs"), 1, "no extra canonical row was written");
});
