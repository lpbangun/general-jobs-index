// Driver seam (architecture.md §4.2): the miniflare driver is exercised for real,
// the remote driver is exercised offline with an injected process runner so the
// command construction, batching and output parsing are pinned without touching
// the network or a remote database.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  COMMAND_BUDGET_BYTES,
  D1SqlError,
  MAX_COMMAND_ARG_BYTES,
  MiniflareD1Driver,
  WranglerRemoteDriver,
  chunkRenderedStatements,
  inlineSqlParams,
  parseWranglerOutput,
  type WranglerCommandResult,
} from "../src/db/d1-driver";

const BANNER = [
  " ⛅️ wrangler 4.136.3",
  "──────────────────────────────────────────────",
  "├ Checking if file needs uploading",
].join("\n");

function okResult(payload: unknown): WranglerCommandResult {
  return { code: 0, stdout: `${BANNER}\n${JSON.stringify(payload, null, 2)}\n`, stderr: "" };
}

test("miniflare driver: query, run and batch shapes", async () => {
  const driver = await MiniflareD1Driver.create();
  try {
    await driver.run("CREATE TABLE probe (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const insert = await driver.run("INSERT INTO probe (id, value) VALUES (?, ?)", ["a", "1"]);
    assert.equal(insert.changes, 1);
    const ignored = await driver.run("INSERT OR IGNORE INTO probe (id, value) VALUES (?, ?)", [
      "a",
      "2",
    ]);
    assert.equal(ignored.changes, 0);

    const rows = await driver.query<{ id: string; value: string }>(
      "SELECT id, value FROM probe ORDER BY id",
    );
    assert.deepEqual(rows, [{ id: "a", value: "1" }]);

    const batched = await driver.batch([
      { sql: "INSERT INTO probe (id, value) VALUES ('b', '2')" },
      { sql: "UPDATE probe SET value = ? WHERE id = ?", params: ["3", "a"] },
      { sql: "DELETE FROM probe WHERE id = 'b'" },
    ]);
    assert.deepEqual(batched, [{ changes: 1 }, { changes: 1 }, { changes: 1 }]);
    assert.deepEqual(await driver.query("SELECT id, value FROM probe"), [{ id: "a", value: "3" }]);
    assert.deepEqual(await driver.batch([]), []);
  } finally {
    await driver.dispose();
  }
});

test("miniflare driver can persist its state under a caller-provided root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gji-d1-"));
  try {
    const first = await MiniflareD1Driver.create({ persistTo: root });
    await first.run("CREATE TABLE probe (id TEXT PRIMARY KEY)");
    await first.run("INSERT INTO probe (id) VALUES ('kept')");
    await first.dispose();

    const second = await MiniflareD1Driver.create({ persistTo: root });
    try {
      assert.deepEqual(await second.query("SELECT id FROM probe"), [{ id: "kept" }]);
    } finally {
      await second.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("inlineSqlParams renders literals and leaves quoted placeholders alone", () => {
  assert.equal(inlineSqlParams("SELECT ?", ["a'b"]), "SELECT 'a''b'");
  assert.equal(inlineSqlParams("SELECT ?, ?, ?", [1, null, true]), "SELECT 1, NULL, 1");
  assert.equal(inlineSqlParams("SELECT '?' AS q WHERE id = ?", ["x"]), "SELECT '?' AS q WHERE id = 'x'");
  assert.equal(inlineSqlParams("SELECT ? -- ?\n", ["x"]), "SELECT 'x' -- ?\n");
  assert.throws(() => inlineSqlParams("SELECT ?", []), /placeholder count/);
  assert.throws(() => inlineSqlParams("SELECT 1", ["x"]), /parameter count/);
  assert.throws(() => inlineSqlParams("SELECT ?", [{ nested: true }]), /Cannot bind/);
});

test("parseWranglerOutput reads past banner lines and surfaces SQL errors", () => {
  const parsed = parseWranglerOutput(
    `${BANNER}\n[{"results":[{"n":1}],"success":true,"meta":{"changes":1}}]`,
  );
  assert.deepEqual(parsed, [{ results: [{ n: 1 }], success: true, meta: { changes: 1 } }]);
  assert.throws(
    () => parseWranglerOutput('{"error":{"text":"D1_ERROR: no such table: missing"}}'),
    (error: unknown) => error instanceof D1SqlError && /no such table/.test(error.message),
  );
  assert.throws(() => parseWranglerOutput("not json at all"), /Unexpected wrangler d1 output/);
});

test("remote driver batches one invocation per batch and reports changes", async () => {
  const invocations: string[][] = [];
  const driver = new WranglerRemoteDriver({
    spawn: async (args) => {
      invocations.push([...args]);
      return okResult([
        { results: [], success: true, meta: { changes: 1 } },
        { results: [{ n: 2 }], success: true, meta: { changes: 0 } },
      ]);
    },
  });

  const changes = await driver.batch([
    { sql: "INSERT INTO jobs (id) VALUES (?)", params: ["job_1"] },
    { sql: "SELECT COUNT(*) AS n FROM jobs" },
  ]);
  assert.deepEqual(changes, [{ changes: 1 }, { changes: 0 }]);
  assert.equal(invocations.length, 1);
  const args = invocations[0];
  assert.deepEqual(args.slice(0, 6), [
    "d1",
    "execute",
    "general-jobs-index",
    "--remote",
    "--json",
    "-y",
  ]);
  assert.equal(args[6], "--command");
  assert.equal(args[7], "INSERT INTO jobs (id) VALUES ('job_1');\nSELECT COUNT(*) AS n FROM jobs");
});

test("remote driver query returns rows and rejects failed invocations", async () => {  const rows = await new WranglerRemoteDriver({
    database: "gji-other",
    spawn: async (args) => {
      assert.equal(args[2], "gji-other");
      return okResult([{ results: [{ id: "job_1" }], success: true, meta: { changes: 0 } }]);
    },
  }).query("SELECT id FROM jobs");

  assert.deepEqual(rows, [{ id: "job_1" }]);

  await assert.rejects(
    new WranglerRemoteDriver({
      spawn: async () => ({ code: 1, stdout: "", stderr: "Authentication error [code: 10000]" }),
    }).query("SELECT 1"),
    /wrangler d1 execute failed \(exit 1\): Authentication error/,
  );

  await assert.rejects(
    new WranglerRemoteDriver({
      spawn: async () =>
        okResult([{ results: [], success: false, error: { text: "D1_ERROR: constraint failed" } }]),
    }).run("INSERT INTO jobs (id) VALUES ('job_1')"),
    (error: unknown) => error instanceof D1SqlError && /constraint failed/.test(error.message),
  );

  await assert.rejects(
    new WranglerRemoteDriver({
      spawn: async () => okResult([{ results: [], success: true, meta: { changes: 0 } }]),
    }).batch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }]),
    /returned 1 results for 2 statements/,
  );
});

test("chunkRenderedStatements packs by UTF-8 byte budget without splitting statements", () => {
  // Fits in one chunk: 2 statements, 2 separator bytes.
  assert.deepEqual(chunkRenderedStatements(["A", "B"], 5), [["A", "B"]]);
  // The separator counts: 3 + 2 + 3 = 8 > 7, so the second statement moves on.
  assert.deepEqual(chunkRenderedStatements(["AAA", "BBB"], 7), [["AAA"], ["BBB"]]);
  // Statement order survives a split, and each chunk is under the budget.
  const chunks = chunkRenderedStatements(["x".repeat(6), "y".repeat(6), "z"], 9);
  assert.deepEqual(chunks, [["x".repeat(6)], ["y".repeat(6), "z"]]);
  // A statement larger than the budget travels alone (executeChunk then reports
  // its real size instead of letting execve fail with E2BIG).
  assert.deepEqual(chunkRenderedStatements(["ok", "big".repeat(4)], 5), [["ok"], ["bigbigbigbig"]]);
  // Byte counting, not character counting: 4 two-byte characters are 8 bytes.
  assert.deepEqual(chunkRenderedStatements(["éééé", "ok"], 9), [["éééé"], ["ok"]]);
  assert.deepEqual(chunkRenderedStatements([], 10), []);
});

test("remote driver splits an oversized batch across invocations in order", async () => {
  const invocations: string[][] = [];
  const driver = new WranglerRemoteDriver({
    spawn: async (args) => {
      invocations.push([...args]);
      const command = args[args.length - 1] ?? "";
      const statements = command.split(";\n");
      return okResult(
        statements.map((_, index) => ({ results: [], success: true, meta: { changes: index + 1 } })),
      );
    },
  });
  // Two statements, each bigger than half the budget: they cannot share one
  // invocation without crossing the OS argument limit.
  const half = "x".repeat(Math.floor(COMMAND_BUDGET_BYTES * 0.6));
  const changes = await driver.batch([
    { sql: `UPDATE jobs SET summary='${half}' WHERE id='job_1'` },
    { sql: `UPDATE jobs SET summary='${half}' WHERE id='job_2'` },
  ]);
  assert.deepEqual(changes, [{ changes: 1 }, { changes: 1 }]);
  assert.equal(invocations.length, 2);
  for (const args of invocations) {
    assert.ok(
      Buffer.byteLength(args[args.length - 1], "utf8") <= COMMAND_BUDGET_BYTES,
      "every invocation stays inside the byte budget",
    );
    assert.equal(args[args.length - 2], "--command");
  }
  assert.match(invocations[0][invocations[0].length - 1], /job_1/);
  assert.match(invocations[1][invocations[1].length - 1], /job_2/);
});

test("remote driver reports a statement above the hard argument limit", async () => {
  let spawned = 0;
  const driver = new WranglerRemoteDriver({
    spawn: async () => {
      spawned += 1;
      return okResult([{ results: [], success: true, meta: { changes: 0 } }]);
    },
  });
  await assert.rejects(
    driver.run(`UPDATE jobs SET summary='${"x".repeat(MAX_COMMAND_ARG_BYTES)}' WHERE id='job_1'`),
    /above the 131072-byte argument limit/,
  );
  assert.equal(spawned, 0, "nothing is spawned once the argument limit is known to be crossed");
});

test("local run keeps its statement and changes() in one invocation", async () => {
  const invocations: string[][] = [];
  const driver = new WranglerRemoteDriver({
    mode: "local",
    spawn: async (args) => {
      invocations.push([...args]);
      const command = args[args.length - 1] ?? "";
      return okResult(
        command.split(";\n").map((sql) =>
          sql.startsWith("SELECT changes()")
            ? { results: [{ changes: 1 }], success: true, meta: { changes: 0 } }
            : { results: [], success: true, meta: { duration: 1 } },
        ),
      );
    },
  });
  const result = await driver.run("INSERT OR IGNORE INTO refresh_runs (run_key) VALUES (?)", ["k"]);
  assert.equal(result.changes, 1);
  assert.equal(invocations.length, 1);
  assert.match(invocations[0][invocations[0].length - 1], /SELECT changes\(\) AS changes$/);
});
