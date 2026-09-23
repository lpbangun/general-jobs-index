import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  executeRefreshOnce,
  phaseRefreshRunKey,
  validRunKey,
  type RefreshRunStore,
  type StoredRefreshResponse,
} from "../src/lib/refresh-idempotency";

type Body = { ok: boolean };

class FakeStore implements RefreshRunStore<Body> {
  readonly claims: string[] = [];
  readonly completions: Array<{ runKey: string; response: StoredRefreshResponse<Body> }> = [];

  constructor(
    private readonly claimed: boolean,
    private readonly stored: StoredRefreshResponse<Body> | null = null
  ) {}

  async claim(runKey: string) {
    this.claims.push(runKey);
    return this.claimed;
  }

  async read() {
    return this.stored;
  }

  async complete(runKey: string, response: StoredRefreshResponse<Body>) {
    this.completions.push({ runKey, response });
  }
}

test("run keys accept only the ported shape", () => {
  assert.equal(validRunKey("run-2026-09-23-01"), true);
  assert.equal(validRunKey("aaaaaaaa"), true);
  assert.equal(validRunKey("A1._:-".padEnd(8, "b")), true);
  assert.equal(validRunKey("a".repeat(128)), true);
  assert.equal(validRunKey("a".repeat(129)), false);
  assert.equal(validRunKey("abcdefg"), false);
  assert.equal(validRunKey("-abcdefgh"), false);
  assert.equal(validRunKey("_abcdefgh"), false);
  assert.equal(validRunKey("has space"), false);
  assert.equal(validRunKey(""), false);
});

test("an invalid idempotency key fails before the store is touched", async () => {
  const store = new FakeStore(true);
  await assert.rejects(
    executeRefreshOnce("bad key", store, async () => ({ completed: false, httpStatus: 200, body: { ok: true } })),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Invalid Idempotency-Key.");
      return true;
    }
  );
  assert.deepEqual(store.claims, []);
  assert.deepEqual(store.completions, []);
});

test("the first execution claims, runs, and stores a completed response", async () => {
  const store = new FakeStore(true);
  let workCalls = 0;
  const execution = await executeRefreshOnce("run-0001", store, async () => {
    workCalls += 1;
    return { completed: false, httpStatus: 202, body: { ok: true } };
  });
  assert.equal(workCalls, 1);
  assert.deepEqual(execution, {
    kind: "executed",
    response: { completed: true, httpStatus: 202, body: { ok: true } },
  });
  assert.deepEqual(store.claims, ["run-0001"]);
  assert.deepEqual(store.completions, [
    { runKey: "run-0001", response: { completed: true, httpStatus: 202, body: { ok: true } } },
  ]);
});

test("a completed duplicate replays the stored response without running work", async () => {
  const stored = { completed: true, httpStatus: 200, body: { ok: true } };
  const store = new FakeStore(false, stored);
  let workCalls = 0;
  const execution = await executeRefreshOnce("run-0002", store, async () => {
    workCalls += 1;
    return { completed: false, httpStatus: 200, body: { ok: false } };
  });
  assert.equal(workCalls, 0);
  assert.deepEqual(execution, { kind: "replayed", response: stored });
  assert.deepEqual(store.completions, []);
});

test("an unfinished duplicate reports duplicate_in_progress", async () => {
  const pending = new FakeStore(false, { completed: false, httpStatus: 202, body: { ok: false } });
  const missing = new FakeStore(false, null);
  for (const store of [pending, missing]) {
    const execution = await executeRefreshOnce("run-0003", store, async () => {
      throw new Error("work must not run");
    });
    assert.deepEqual(execution, { kind: "duplicate_in_progress" });
    assert.deepEqual(store.completions, []);
  }
});

test("phase run keys hash the phase prefix deterministically", async () => {
  const expected = createHash("sha256").update("canonical:run-0004").digest("hex");
  assert.equal(await phaseRefreshRunKey("run-0004", "canonical"), `canonical:${expected}`);
  assert.match(await phaseRefreshRunKey("run-0004", "discovery"), /^discovery:[0-9a-f]{64}$/);
  assert.notEqual(
    await phaseRefreshRunKey("run-0004", "canonical"),
    await phaseRefreshRunKey("run-0004", "discovery")
  );
  assert.equal(
    await phaseRefreshRunKey("run-0004", "canonical"),
    await phaseRefreshRunKey("run-0004", "canonical")
  );
});
