// FTS5 surface: `jobs_fts` is a porter/unicode61 index rowid-aligned with
// `jobs.rowid` and kept in sync by the SQL triggers (VAL-EVAL-004 offline leg,
// VAL-API-002 stemming at the database level).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { FTS_COLUMNS, FTS_TABLE, FTS_TOKENIZER } from "../src/db/schema";
import { createTestDatabase } from "./helpers/d1";

type JobSeed = {
  id: string;
  title: string;
  summary?: string;
  location?: string;
  externalId?: string;
};

async function seedJob(driver: MiniflareD1Driver, job: JobSeed): Promise<void> {
  await driver.run(
    `INSERT INTO jobs (id, provider, source_id, board_id, external_id, title, summary, location, canonical_url)
     VALUES (?, 'ashby', 'ashby_acme', 'acme', ?, ?, ?, ?, ?)`,
    [
      job.id,
      job.externalId ?? `ext-${job.id}`,
      job.title,
      job.summary ?? "",
      job.location ?? "",
      `https://jobs.example/${job.id}`,
    ],
  );
}

async function matchIds(driver: MiniflareD1Driver, query: string): Promise<string[]> {
  const rows = await driver.query<{ id: string }>(
    `SELECT j.id AS id FROM ${FTS_TABLE} f JOIN jobs j ON j.rowid = f.rowid
     WHERE ${FTS_TABLE} MATCH ? ORDER BY j.id`,
    [query],
  );
  return rows.map((row) => row.id);
}

test("jobs_fts is an fts5 table with the porter unicode61 tokenizer", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const [definition] = await driver.query<{ sql: string; type: string }>(
      "SELECT type, sql FROM sqlite_master WHERE name = ?",
      [FTS_TABLE],
    );
    assert.equal(definition.type, "table");
    assert.match(definition.sql, /USING fts5/i);
    assert.ok(definition.sql.includes(FTS_TOKENIZER));
    const columns = await driver.query<{ name: string }>(`PRAGMA table_info(${FTS_TABLE})`);
    for (const column of FTS_COLUMNS) {
      assert.ok(columns.some((row) => row.name === column), `missing fts column ${column}`);
    }
    const triggers = await driver.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='jobs' ORDER BY name",
    );
    assert.deepEqual(
      triggers.map((row) => row.name),
      ["jobs_fts_delete", "jobs_fts_insert", "jobs_fts_update"],
    );
  } finally {
    await dispose();
  }
});

test("porter stemming: 'nurse' hits a 'nursing' row and 'nursing' hits a nurse row", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedJob(driver, {
      id: "job_nursing",
      title: "Director of Nursing",
      summary: "Lead the nursing staff.",
      location: "Boise, ID",
    });
    await seedJob(driver, {
      id: "job_nurse",
      title: "Registered Nurse",
      summary: "Provide patient care.",
      location: "Austin, TX",
    });
    await seedJob(driver, {
      id: "job_welder",
      title: "Welder",
      summary: "Fabricate steel structures.",
      location: "Gary, IN",
    });

    assert.deepEqual(await matchIds(driver, "nurse"), ["job_nurse", "job_nursing"]);
    assert.deepEqual(await matchIds(driver, "nursing"), ["job_nurse", "job_nursing"]);
    assert.deepEqual(await matchIds(driver, "nurs*"), ["job_nurse", "job_nursing"]);
    assert.deepEqual(await matchIds(driver, "welder"), ["job_welder"]);
    assert.deepEqual(await matchIds(driver, "nurse AND austin"), ["job_nurse"]);
    assert.deepEqual(await matchIds(driver, "nurse NOT boise"), ["job_nurse"]);
    assert.deepEqual(await matchIds(driver, "zzzznonexistentterm9"), []);
  } finally {
    await dispose();
  }
});

test("match scope is title + summary + location", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedJob(driver, {
      id: "job_scope",
      title: "Facilities Technician",
      summary: "Maintains the greenhouse calibration rig.",
      location: "Tucson, AZ",
    });
    assert.deepEqual(await matchIds(driver, "greenhouse"), ["job_scope"]);
    assert.deepEqual(await matchIds(driver, "Tucson"), ["job_scope"]);
  } finally {
    await dispose();
  }
});

test("unicode61 folds diacritics for both index and query", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedJob(driver, { id: "job_cafe", title: "Café Attendant", location: "Montréal, QC" });
    assert.deepEqual(await matchIds(driver, "cafe"), ["job_cafe"]);
    assert.deepEqual(await matchIds(driver, "montreal"), ["job_cafe"]);
  } finally {
    await dispose();
  }
});

test("triggers keep jobs_fts rowid-aligned across insert, update and delete", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedJob(driver, { id: "job_1", title: "Registered Nurse" });
    await seedJob(driver, { id: "job_2", title: "Line Cook" });

    const aligned = await driver.query<{ id: string; rowid: number }>(
      `SELECT j.id AS id, f.rowid AS rowid FROM ${FTS_TABLE} f JOIN jobs j ON j.rowid = f.rowid ORDER BY f.rowid`,
    );
    assert.deepEqual(aligned.map((row) => row.id), ["job_1", "job_2"]);
    const [rowCount] = await driver.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${FTS_TABLE}`);
    assert.equal(rowCount.n, 2);

    // A non-indexed column update rewrites the same fts row (no duplicate).
    await driver.run("UPDATE jobs SET snapshot_run_id = ? WHERE id = ?", ["run_2", "job_1"]);
    const [afterUpdate] = await driver.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${FTS_TABLE}`);
    assert.equal(afterUpdate.n, 2);

    // Indexed column update is visible immediately.
    await driver.run("UPDATE jobs SET title = ? WHERE id = ?", ["Warehouse Associate", "job_2"]);
    assert.deepEqual(await matchIds(driver, "warehouse"), ["job_2"]);
    assert.deepEqual(await matchIds(driver, "cook"), []);

    // Delete removes the index row.
    await driver.run("DELETE FROM jobs WHERE id = ?", ["job_1"]);
    assert.deepEqual(await matchIds(driver, "nurse"), []);
    const [afterDelete] = await driver.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${FTS_TABLE}`);
    assert.equal(afterDelete.n, 1);
  } finally {
    await dispose();
  }
});
