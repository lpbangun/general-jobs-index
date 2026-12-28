import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTestDatabase } from "./helpers/d1";
import { createFixtureTransport } from "../src/discovery/collectors";
import { loadSourceReceipts } from "../src/discovery/sources";
import { persistReviewedSourceReceipts, submitDiscoveryOperation } from "../src/discovery/operations";
import { runOneDiscoveryOperation, runScheduledDiscoveryStep } from "../src/discovery/scheduler";

const AT = "2026-09-30T12:30:00.000Z";
const remoteOkReceipt = () => loadSourceReceipts("manifest/sources.json").find((item) => item.source_id === "remoteok-api")!;
const remoteOkBody = readFileSync("fixtures/discovery/providers/remoteok.json", "utf8");
const fixtureTransport = () => createFixtureTransport({
  "https://remoteok.com/api": { body: remoteOkBody },
});

async function seed(driver: Parameters<typeof persistReviewedSourceReceipts>[0]) {
  const receipts = loadSourceReceipts("manifest/sources.json");
  await persistReviewedSourceReceipts(driver, receipts as unknown as Record<string, unknown>[], AT);
}

test("safe-disabled scheduled cycle records a terminal refusal and replays without transport or refresh", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seed(driver);
    let fetches = 0;
    let refreshes = 0;
    const transport = {
      requests: [] as string[],
      async get(url: string) { fetches += 1; this.requests.push(url); throw new Error("unexpected network"); },
    };
    const options = {
      driver,
      cycleKey: "discovery:safe-disabled-20260930",
      sourceReceipts: [remoteOkReceipt()],
      transport,
      now: () => AT,
      refreshApprovedBoards: async () => { refreshes += 1; return {}; },
    };
    const first = await runScheduledDiscoveryStep(options);
    assert.equal(first.state, "refused");
    assert.match(first.error ?? "", /disabled/);
    const replay = await runScheduledDiscoveryStep(options);
    assert.equal(replay.state, "refused");
    assert.equal(replay.replayed, true);
    assert.equal(fetches, 0);
    assert.equal(refreshes, 0);
  } finally {
    await dispose();
  }
});

test("scheduled source checkpoint resumes, refreshes the approved registry once, and is idempotent", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seed(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=0 WHERE id=1");
    const transport = fixtureTransport();
    let refreshes = 0;
    const options = {
      driver,
      cycleKey: "discovery:checkpoint-20260930",
      sourceReceipts: [remoteOkReceipt()],
      transport,
      now: () => AT,
      refreshApprovedBoards: async (runKey: string) => {
        refreshes += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { run_key: runKey, boards: { approved: 39, attempted: 39 }, status: "success" };
      },
    };
    const parallel = await Promise.all([
      runScheduledDiscoveryStep(options),
      runScheduledDiscoveryStep(options),
    ]);
    assert.equal(transport.requests.length, 1, "the leased checkpoint prevents concurrent double-fetch");
    const resumed = await runScheduledDiscoveryStep(options);
    assert.ok(parallel.some((result) => result.state === "completed") || resumed.state === "completed");
    assert.equal(refreshes, 1, "only one scheduler invocation runs the lifecycle seam");
    const completed = parallel.find((result) => result.state === "completed") ?? resumed;
    assert.equal(completed.metrics.leads, 2);
    assert.equal(completed.metrics.candidates, 2);
    assert.equal(completed.metrics.net_new_admissions, 0);
    const [candidateCount] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_candidates");
    const [admissions] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_admissions");
    assert.equal(Number(candidateCount?.count), 2);
    assert.equal(Number(admissions?.count), 0, "source lead and board resolution never substitute for a board permission receipt");
    const replay = await runScheduledDiscoveryStep(options);
    assert.equal(replay.state, "completed");
    assert.equal(replay.replayed, true);
    assert.equal(transport.requests.length, 1);
    assert.equal(refreshes, 1);
  } finally {
    await dispose();
  }
});

test("a global stop during a scheduled source response prevents later persistence and whole-board refresh", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seed(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=0 WHERE id=1");
    let refreshes = 0;
    const transport = {
      requests: [] as string[],
      async get(url: string) {
        this.requests.push(url);
        await driver.run("UPDATE discovery_control SET stopped=1 WHERE id=1");
        return { status: 200, body: remoteOkBody };
      },
    };
    const result = await runScheduledDiscoveryStep({
      driver,
      cycleKey: "discovery:stop-in-flight-20260930",
      sourceReceipts: [remoteOkReceipt()],
      transport,
      now: () => AT,
      refreshApprovedBoards: async () => { refreshes += 1; return {}; },
    });
    assert.equal(result.state, "stopped", result.error ?? "");
    assert.equal(transport.requests.length, 1);
    assert.equal(refreshes, 0, "a stop observed after an in-flight response blocks the refresh stage");
    const [candidates] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_candidates");
    assert.equal(Number(candidates?.count), 0, "no candidate persistence occurs after the new stop");
  } finally {
    await dispose();
  }
});

test("two concurrent operation ticks claim at most one source fetch; terminal replay is a no-op", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seed(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=0 WHERE id=1");
    const submitted = await submitDiscoveryOperation(driver, {
      criteria: { sector: "Logistics & Mobility", status: "open" },
      sources: ["remoteok-api"],
      max_operations: 1,
    }, "worker-safe-client", "operation-tick-1", AT);
    assert.equal(submitted.status, 202);
    if (submitted.status !== 202) return;
    assert.equal(submitted.operation.state, "queued");
    const transport = fixtureTransport();
    const ticks = await Promise.all([
      runOneDiscoveryOperation(driver, { now: () => AT, transport }),
      runOneDiscoveryOperation(driver, { now: () => AT, transport }),
    ]);
    assert.equal(transport.requests.length, 1);
    const result = ticks.find((operation) => operation !== null);
    assert.equal(result?.state, "completed");
    assert.equal(result?.request_count, 1);
    assert.equal((result?.results as { leads_recorded?: number }).leads_recorded, 2);
    const replay = await submitDiscoveryOperation(driver, submitted.operation.request, "worker-safe-client", "operation-tick-1", AT);
    assert.equal(replay.status, 202);
    if (replay.status === 202) {
      assert.equal(replay.replayed, true);
      assert.equal(replay.operation.operation_id, submitted.operation.operation_id);
    }
    assert.equal(await runOneDiscoveryOperation(driver, { now: () => AT, transport }), null);
    assert.equal(transport.requests.length, 1);
    const [admissions] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_admissions");
    assert.equal(Number(admissions?.count), 0);
  } finally {
    await dispose();
  }
});

test("queued operation observes durable stop control before any source fetch", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seed(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1 WHERE id=1");
    const submitted = await submitDiscoveryOperation(driver, {
      criteria: { status: "open" }, sources: ["remoteok-api"], max_operations: 1,
    }, "stop-control-client", null, AT);
    assert.equal(submitted.status, 202);
    if (submitted.status !== 202) return;
    await driver.run("UPDATE discovery_control SET stopped=1 WHERE id=1");
    const transport = fixtureTransport();
    const stopped = await runOneDiscoveryOperation(driver, { now: () => AT, transport });
    assert.equal(stopped?.state, "stopped");
    assert.equal(transport.requests.length, 0);
  } finally {
    await dispose();
  }
});
