// Test-only helpers (not ported files): board-source seeding, `NormalizedJob`
// fixtures and the row-for-row zero-mutation harness (VAL-LIFE-021) shared by the
// lifecycle integration tests.
import assert from "node:assert/strict";
import type { D1Driver } from "../../src/db/d1-driver";
import type { NormalizedJob } from "../../src/lib/ats-adapters";
import type { CanonicalBoardSource } from "../../src/lib/canonical-refresh-store";

export type SourceSeed = CanonicalBoardSource & {
  employer?: string;
  sector?: string;
};

/**
 * Register a board_sources row (the caller owns that row, exactly like the
 * ingest runner does from the manifest); the store only ever UPDATES it.
 */
export async function seedBoardSource(driver: D1Driver, source: SourceSeed): Promise<void> {
  await driver.run(
    `INSERT INTO board_sources (
      id, board_id, provider, employer, domain, careers_url, sector,
      review_status, discovery_status, first_discovered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', 'active', ?)`,
    [
      source.id,
      source.boardId,
      source.provider,
      source.employer ?? "",
      `${source.boardId}.example.test`,
      `https://${source.boardId}.example.test/careers`,
      source.sector ?? "Other",
      "2026-09-01T00:00:00.000Z",
    ],
  );
}

/** A canonical `NormalizedJob` fixture; ids keep canonical URLs unique per job. */
export function normalizedJob(
  externalId: string,
  overrides: Partial<NormalizedJob> = {},
): NormalizedJob {
  return {
    externalId,
    title: `Clinical Nurse ${externalId}`,
    roleFamily: "People operations",
    location: "Remote - US",
    remoteStatus: "Remote",
    employmentType: "Full-time",
    compensation: "See posting",
    canonicalUrl: `https://jobs.example.test/board/${externalId}`,
    publishedAt: "2026-09-01T00:00:00.000Z",
    description: `Canonical fixture body for ${externalId}.`,
    summary: `Canonical fixture body for ${externalId}.`,
    ...overrides,
  };
}

/** `count` distinct canonical jobs sharing an external-id prefix. */
export function openIdentities(prefix: string, count: number): NormalizedJob[] {
  return Array.from({ length: count }, (_, index) => normalizedJob(`${prefix}-${index}`));
}

export type JobStateDump = {
  /** Serialized full `jobs` dump (every column, ordered by id). */
  jobs: string;
  /** Serialized full `job_observations` dump (every column, ordered by id). */
  observations: string;
  changes: number;
};

export async function dumpJobState(driver: D1Driver): Promise<JobStateDump> {
  const jobs = await driver.query("SELECT * FROM jobs ORDER BY id");
  const observations = await driver.query("SELECT * FROM job_observations ORDER BY id");
  const [changeRow] = await driver.query<{ count: number }>(
    "SELECT COUNT(*) AS count FROM changes",
  );
  return {
    jobs: JSON.stringify(jobs),
    observations: JSON.stringify(observations),
    changes: Number(changeRow?.count ?? 0),
  };
}

/**
 * The zero-mutation proof (VAL-LIFE-021): every unsafe-snapshot path must leave
 * `jobs` and `job_observations` byte-for-byte identical and add zero `changes`
 * rows. Only receipt tables and `board_sources` bookkeeping may differ.
 */
export function assertZeroJobMutation(before: JobStateDump, after: JobStateDump): void {
  assert.equal(after.jobs, before.jobs, "jobs rows changed on an unsafe-snapshot path");
  assert.equal(
    after.observations,
    before.observations,
    "job_observations rows changed on an unsafe-snapshot path",
  );
  assert.equal(after.changes, before.changes, "changes gained rows on an unsafe-snapshot path");
}

export async function boardSourceRow(
  driver: D1Driver,
  id: string,
): Promise<Record<string, unknown>> {
  const [row] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM board_sources WHERE id=?",
    [id],
  );
  assert.ok(row, `board_sources row ${id} missing`);
  return row;
}

export async function snapshotRows(
  driver: D1Driver,
  runId: string,
): Promise<Array<Record<string, unknown>>> {
  return driver.query<Record<string, unknown>>(
    `SELECT * FROM canonical_source_snapshots WHERE run_id=? ORDER BY captured_at`,
    [runId],
  );
}

export async function snapshotMemberCounts(
  driver: D1Driver,
  snapshotId: string,
): Promise<Record<string, number>> {
  const rows = await driver.query<{ kind: string; count: number }>(
    `SELECT kind, COUNT(*) AS count FROM canonical_snapshot_members
      WHERE snapshot_id=? GROUP BY kind`,
    [snapshotId],
  );
  return Object.fromEntries(rows.map((row) => [row.kind, Number(row.count)]));
}

export async function countRows(
  driver: D1Driver,
  table: string,
  where = "1=1",
  params: readonly unknown[] = [],
): Promise<number> {
  const [row] = await driver.query<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`,
    params,
  );
  return Number(row?.count ?? 0);
}

export function pick<T extends Record<string, unknown>>(
  row: T,
  fields: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(fields.map((field) => [field, row[field]]));
}
