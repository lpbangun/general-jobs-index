// Refresh-run idempotency against a REAL D1 (miniflare): claim / read / durable
// completion, and the ported `executeRefreshOnce` replay semantics on top of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeRefreshOnce } from "../src/lib/refresh-idempotency";
import {
  D1RefreshRunStore,
  claimRefreshRun,
  completeRefreshRun,
  readRefreshRun,
} from "../src/db/refresh-run-store";
import { createTestDatabase } from "./helpers/d1";

const DURABLE_MESSAGE = "Refresh run completion was not durably persisted.";
type RunBody = { ok: boolean };

test("claim is first-writer-wins and read reports an in-flight run as null", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const store = new D1RefreshRunStore<RunBody>(driver);
    assert.equal(await store.claim("refresh-run-000001"), true);
    assert.equal(await store.claim("refresh-run-000001"), false);
    assert.equal(await store.read("refresh-run-000001"), null);

    const [row] = await driver.query<{ runKey: string; requestedAt: string; status: string; completedAt: string | null }>(
      "SELECT run_key AS runKey, requested_at AS requestedAt, status, completed_at AS completedAt FROM refresh_runs",
    );
    assert.equal(row.runKey, "refresh-run-000001");
    assert.equal(row.status, "running");
    assert.equal(row.completedAt, null);
    assert.ok(Number.isFinite(Date.parse(row.requestedAt)));
  } finally {
    await dispose();
  }
});

test("completion must be durable: unknown and already-completed keys throw the ported message", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const response = { httpStatus: 200, body: { ok: true } };
    await assert.rejects(
      completeRefreshRun(driver, "unknown-run-000001", response),
      (error: unknown) => error instanceof Error && error.message === DURABLE_MESSAGE,
    );

    await claimRefreshRun(driver, "refresh-run-000001", "2026-09-23T10:00:00.000Z");
    await completeRefreshRun(driver, "refresh-run-000001", response);
    await assert.rejects(
      completeRefreshRun(driver, "refresh-run-000001", response),
      (error: unknown) => error instanceof Error && error.message === DURABLE_MESSAGE,
    );
  } finally {
    await dispose();
  }
});

test("a completed run persists the full row shape and gates replay", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const store = new D1RefreshRunStore<RunBody>(driver);
    const refreshRunId = "refresh-run-000001";
    assert.equal(await store.claim(refreshRunId), true);
    await store.complete(refreshRunId, { completed: true, httpStatus: 200, body: { ok: true } });

    const [row] = await driver.query<{
      runKey: string;
      requestedAt: string;
      completedAt: string;
      status: string;
      httpStatus: number;
      responseJson: string;
    }>(
      `SELECT run_key AS runKey, requested_at AS requestedAt, completed_at AS completedAt,
        status, http_status AS httpStatus, response_json AS responseJson FROM refresh_runs`,
    );
    assert.equal(row.runKey, refreshRunId);
    assert.equal(row.status, "completed");
    assert.equal(row.httpStatus, 200);
    assert.ok(Number.isFinite(Date.parse(row.requestedAt)));
    assert.ok(Number.isFinite(Date.parse(row.completedAt)));
    // Ported shape: `response_json` holds the work response BODY; the
    // completion marker is the status/completed_at column pair (oh-shi data.ts:1128).
    assert.deepEqual(JSON.parse(row.responseJson), { ok: true });

    const read = await readRefreshRun<RunBody>(driver, refreshRunId);
    assert.deepEqual(read, { completed: true, httpStatus: 200, body: { ok: true } });
  } finally {
    await dispose();
  }
});

test("executeRefreshOnce: work runs once, the replay is byte-identical and mutation-free", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const store = new D1RefreshRunStore<RunBody>(driver);
    const refreshRunId = "refresh-run-000001";
    let workCalls = 0;
    const work = async () => {
      workCalls += 1;
      await driver.run(
        `INSERT INTO changes (id, entity_id, change_type, occurred_at) VALUES ('change_open_job_1_ccccccccccccccc1', 'job_1', 'job_opened', '2026-09-23T10:00:00.000Z')`,
      );
      return { completed: false, httpStatus: 200, body: { ok: true } };
    };

    const first = await executeRefreshOnce<RunBody>(refreshRunId, store, work);
    assert.equal(first.kind, "executed");
    assert.equal(workCalls, 1);

    const dump = async () =>
      JSON.stringify(
        await driver.query("SELECT id, change_type AS changeType, occurred_at AS occurredAt FROM changes ORDER BY id"),
      );
    const before = await dump();

    const replay = await executeRefreshOnce<RunBody>(refreshRunId, store, work);
    assert.equal(replay.kind, "replayed");
    assert.equal(workCalls, 1);
    if (replay.kind !== "replayed" || first.kind !== "executed") throw new Error("unreachable");
    assert.deepEqual(replay.response, first.response);
    assert.deepEqual(replay.response, { completed: true, httpStatus: 200, body: { ok: true } });
    assert.equal(await dump(), before);
  } finally {
    await dispose();
  }
});

test("executeRefreshOnce: a concurrent claim reports duplicate_in_progress", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const store = new D1RefreshRunStore<RunBody>(driver);
    const refreshRunId = "refresh-run-000001";
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markInFlight = () => {};
    const inFlight = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });
    let workCalls = 0;

    // The winner claims first, then parks inside its work().
    const first = executeRefreshOnce<RunBody>(refreshRunId, store, async () => {
      workCalls += 1;
      markInFlight();
      await held;
      return { completed: false, httpStatus: 200, body: { ok: true } };
    });
    await inFlight;

    // A second caller must not run the work while the claim is held.
    const second = await executeRefreshOnce<RunBody>(refreshRunId, store, async () => {
      workCalls += 1;
      return { completed: false, httpStatus: 200, body: { ok: false } };
    });
    assert.equal(second.kind, "duplicate_in_progress");
    assert.equal(workCalls, 1);

    release();
    assert.equal((await first).kind, "executed");
    const third = await executeRefreshOnce<RunBody>(refreshRunId, store, async () => {
      workCalls += 1;
      return { completed: false, httpStatus: 200, body: { ok: false } };
    });
    assert.equal(third.kind, "replayed");
    assert.equal(workCalls, 1);
  } finally {
    await dispose();
  }
});
