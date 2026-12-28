// Schema surface (VAL-CYC-002 offline leg): the canonical DDL applies once,
// re-applies idempotently, and enforces the decided column set and enums.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SCHEMA_TABLES } from "../src/db/schema";
import {
  BOARD_REVIEW_STATUSES,
  BOARD_RUN_STATUSES,
  CHANGE_TYPES,
  GEOGRAPHY_STATUSES,
  JOB_STATUSES,
  MATCH_METHODS,
  SIGNAL_SOURCE_KINDS,
} from "../src/db/schema";
import {
  applySchema,
  readSchemaSql,
  schemaStatements,
  splitSqlStatements,
} from "../src/db/schema-loader";
import { createTestDatabase } from "./helpers/d1";

const EXPECTED_JOBS_COLUMNS = [
  "id",
  "external_id",
  "provider",
  "source_id",
  "board_id",
  "title",
  "summary",
  "description",
  "location",
  "remote_status",
  "employment_type",
  "role_family",
  "compensation",
  "canonical_url",
  "apply_url",
  "raw_url",
  "source",
  "discovery_channel",
  "status",
  "closed_at",
  "published_at",
  "source_updated_at",
  "first_seen_at",
  "last_seen_at",
  "last_verified_at",
  "sector",
  "geography_status",
  "evidence_url",
  "parser_version",
  "snapshot_run_id",
  "created_at",
  "updated_at",
];

test("splitSqlStatements keeps trigger bodies whole and drops comments", () => {
  const statements = splitSqlStatements(readSchemaSql());
  // One statement per schema object or seed insert — no fragment may be left behind.
  for (const statement of statements) {
    if (statement.startsWith("WITH ")) {
      assert.match(statement, /^WITH launch_status\(manifest_index,review_status\) AS \(VALUES[\s\S]*\)\s*INSERT OR IGNORE INTO discovery_launch_registry_metadata\b/);
    } else {
      assert.match(statement, /^(?:CREATE (?:UNIQUE )?(?:VIRTUAL TABLE|TABLE|TRIGGER|INDEX)|INSERT OR IGNORE INTO)\b/);
    }
  }
  const triggers = statements.filter((statement) => /^CREATE TRIGGER/i.test(statement));
  assert.equal(triggers.length, 3);
  for (const trigger of triggers) {
    // The BEGIN … END body (which contains its own semicolon) is intact.
    assert.match(trigger, /BEGIN[\s\S]*END;$/);
  }
  assert.equal(splitSqlStatements("SELECT 1; SELECT ';' AS x; -- trailing;\n").length, 2);
});

test("schema applies once and re-applies idempotently", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const tables = await driver.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    );
    const names = tables.map((row) => row.name);
    for (const table of SCHEMA_TABLES) {
      assert.ok(names.includes(table), `missing table ${table}`);
    }
    // No duplicates: each table exists exactly once.
    assert.equal(new Set(names).size, names.length);

    const firstApply = await applySchema(driver);
    assert.equal(firstApply, schemaStatements().length);

    // Re-apply after seeding: schema statements are no-ops, data survives.
    await driver.run(
      `INSERT INTO changes (id, entity_type, entity_id, change_type, title, description, occurred_at, source_url)
       VALUES ('change_open_job_1_deadbeefdeadbeef', 'job', 'job_1', 'job_opened', 't', 'd', '2026-09-23T00:00:00.000Z', 'https://x/1')`,
    );
    await applySchema(driver);
    const [counts] = await driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM changes");
    assert.equal(counts.n, 1);
    const afterTables = await driver.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    );
    assert.deepEqual(afterTables.map((row) => row.name), names);
  } finally {
    await dispose();
  }
});

test("jobs keeps the ported column subset plus the project columns", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const columns = await driver.query<{ name: string }>("PRAGMA table_info(jobs)");
    assert.deepEqual(columns.map((column) => column.name), EXPECTED_JOBS_COLUMNS);
    // The dropped social-presence columns and the scoring column are absent —
    // asserted as an exact column set above, so no name needs to be repeated.
    const indexes = await driver.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jobs' ORDER BY name",
    );
    assert.ok(indexes.some((row) => row.name === "jobs_provider_identity_idx"));
  } finally {
    await dispose();
  }
});

test("decided enums are enforced by the schema and match the exported constants", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    let seq = 0;
    const insertJob = (columns: string, values: readonly unknown[]) =>
      driver.run(
        `INSERT INTO jobs (id, provider, source_id, external_id, canonical_url, ${columns})
         VALUES (?, 'ashby', 'ashby_acme', ?, ?, ${values.map(() => "?").join(", ")})`,
        [`job_${(seq += 1)}`, `ext-${seq}`, `https://jobs.example/${seq}`, ...values],
      );

    for (const status of JOB_STATUSES) await insertJob("status", [status]);
    await assert.rejects(insertJob("status", ["verified_open"]), /CHECK constraint failed: status/);

    for (const geography of GEOGRAPHY_STATUSES) {
      await insertJob("geography_status", [geography]);
    }
    await assert.rejects(
      insertJob("geography_status", ["remote_only"]),
      /CHECK constraint failed: geography_status/,
    );

    for (const changeType of CHANGE_TYPES) {
      await driver.run(
        "INSERT INTO changes (id, change_type) VALUES (?, ?)",
        [`change_${changeType}`, changeType],
      );
    }
    await assert.rejects(
      driver.run("INSERT INTO changes (id, change_type) VALUES ('change_bad', 'open')"),
      /CHECK constraint failed: change_type/,
    );

    for (const method of MATCH_METHODS) {
      await driver.run(
        `INSERT INTO job_observations (id, provider, source_id, external_id, match_method)
         VALUES (?, 'ashby', 'ashby_acme', ?, ?)`,
        [`observation_${method}`, `ext-${method}`, method],
      );
    }
    await assert.rejects(
      driver.run(
        `INSERT INTO job_observations (id, provider, source_id, external_id, match_method)
         VALUES ('observation_bad', 'ashby', 'ashby_acme', 'ext-bad', 'guessed')`,
      ),
      /CHECK constraint failed: match_method/,
    );

    for (const status of BOARD_RUN_STATUSES) {
      await driver.run(
        "INSERT INTO board_runs (run_key, board_id, status) VALUES (?, ?, ?)",
        ["run_1", `board_${status}`, status],
      );
    }
    await assert.rejects(
      driver.run("INSERT INTO board_runs (run_key, board_id, status) VALUES ('run_1','board_x','unknown')"),
      /CHECK constraint failed: status/,
    );

    for (const kind of SIGNAL_SOURCE_KINDS) {
      await driver.run(
        "INSERT INTO signals (id, source_id, source_kind, evidence_url) VALUES (?, 'source_1', ?, 'https://x/1')",
        [`signal_${kind}`, kind],
      );
    }
    await assert.rejects(
      driver.run(
        `INSERT INTO signals (id, source_kind, evidence_url) VALUES ('signal_bad', 'web_crawl', 'https://x/1')`,
      ),
      /CHECK constraint failed: source_kind/,
    );

    for (const review of BOARD_REVIEW_STATUSES) {
      await driver.run(
        "INSERT INTO board_sources (id, board_id, provider, review_status) VALUES (?, ?, 'ashby', ?)",
        [`source_${review}`, `board_${review}`, review],
      );
    }
    await assert.rejects(
      driver.run(
        "INSERT INTO board_sources (id, board_id, provider, review_status) VALUES ('source_bad','board_bad','ashby','unknown')",
      ),
      /CHECK constraint failed: review_status/,
    );
  } finally {
    await dispose();
  }
});

test("duplicate identity insert fails on the jobs identity index", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await driver.run(
      `INSERT INTO jobs (id, provider, source_id, external_id, title, summary, location, canonical_url)
       VALUES ('job_1', 'ashby', 'ashby_acme', 'ext-1', 'Registered Nurse', 's', 'Austin, TX', 'https://x/1')`,
    );
    // The frozen duplicate-id evidence inserts only the primary key.
    await assert.rejects(
      driver.run("INSERT INTO jobs (id) VALUES ('job_1')"),
      /UNIQUE constraint failed: jobs\.id/,
    );
    await assert.rejects(
      driver.run(
        `INSERT INTO jobs (id, provider, source_id, external_id, canonical_url)
         VALUES ('job_2', 'ashby', 'ashby_acme', 'ext-1', 'https://x/2')`,
      ),
      /UNIQUE constraint failed: jobs\.provider, jobs\.source_id, jobs\.external_id/,
    );
  } finally {
    await dispose();
  }
});
