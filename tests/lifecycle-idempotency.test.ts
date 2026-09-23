// Refresh-run idempotency against a REAL D1 (miniflare): claim / read / durable
// completion, and the ported `executeRefreshOnce` replay semantics on top of it.
//
// This is the contract's named evidence file for VAL-LIFE-040…044, so it also
// carries the runkey-format vectors (040), the phase-key parity cases (044) and
// the runner-level replay/concurrency legs (041/042) — extended, never forked.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  executeRefreshOnce,
  phaseRefreshRunKey,
  validRunKey,
  type RefreshRunStore,
  type StoredRefreshResponse,
} from "../src/lib/refresh-idempotency";
import {
  D1RefreshRunStore,
  claimRefreshRun,
  completeRefreshRun,
  readRefreshRun,
} from "../src/db/refresh-run-store";
import { runIngestCycle } from "../src/ingest/run";
import { createTestDatabase } from "./helpers/d1";
import {
  clockAt,
  countRows,
  createStubFetcher,
  dumpRunState,
  fixtureJsonResponse,
  manifestFixture,
} from "./helpers/ingest";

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

// ---------------------------------------------------------------------------
// VAL-LIFE-040: runkey format gate (ported regex, exact message, zero effects)
// ---------------------------------------------------------------------------

const VALID_REFRESH_IDS = [
  "abcdefgh",
  "a".repeat(128),
  "run-2026-02-14T12:00:00Z",
  "phase:canonical:x_1.2",
  "2026.02.14_run",
  "Ab0:-._xy",
];

const INVALID_REFRESH_IDS = [
  "",
  "abc",
  "a".repeat(129),
  "-leading",
  ".leading",
  "has space",
  "has/slash",
  "ünïcode",
  "run@key",
  "_leading",
];

test("runkey-format: the ported gate accepts 6 vectors, rejects 10 with the exact message", async () => {
  for (const vector of VALID_REFRESH_IDS) {
    assert.equal(validRunKey(vector), true, `expected a valid run key: ${JSON.stringify(vector)}`);
  }
  for (const vector of INVALID_REFRESH_IDS) {
    assert.equal(validRunKey(vector), false, `expected an invalid run key: ${JSON.stringify(vector)}`);
  }

  const { driver, dispose } = await createTestDatabase();
  try {
    const store = new D1RefreshRunStore<RunBody>(driver);
    let workCalls = 0;
    let claimCalls = 0;
    // Instrumented store: the gate must fire BEFORE any store interaction.
    const counted: RefreshRunStore<RunBody> = {
      claim: (refreshRunId) => {
        claimCalls += 1;
        return store.claim(refreshRunId);
      },
      read: (refreshRunId) => store.read(refreshRunId),
      complete: (refreshRunId, response) => store.complete(refreshRunId, response),
    };
    const work = async () => {
      workCalls += 1;
      return { completed: false, httpStatus: 200, body: { ok: true } };
    };

    for (const vector of INVALID_REFRESH_IDS) {
      await assert.rejects(
        executeRefreshOnce<RunBody>(vector, counted, work),
        (error: unknown) => error instanceof Error && error.message === "Invalid Idempotency-Key.",
        `invalid vector accepted: ${JSON.stringify(vector)}`,
      );
      assert.equal(claimCalls, 0, `claim touched for ${JSON.stringify(vector)}`);
      assert.equal(workCalls, 0, `work ran for ${JSON.stringify(vector)}`);
      assert.equal(await countRows(driver, "refresh_runs", "run_key=?", [vector]), 0);
    }

    for (const [index, vector] of VALID_REFRESH_IDS.entries()) {
      const execution = await executeRefreshOnce<RunBody>(vector, counted, async () => {
        workCalls += 1;
        return { completed: false, httpStatus: 200, body: { ok: true, index } };
      });
      assert.equal(execution.kind, "executed", `valid vector did not execute: ${vector}`);
    }
    assert.equal(workCalls, VALID_REFRESH_IDS.length);
    assert.equal(claimCalls, VALID_REFRESH_IDS.length);
  } finally {
    await dispose();
  }
});

// ---------------------------------------------------------------------------
// VAL-LIFE-044: phase-key derivation parity with the ported implementation
// ---------------------------------------------------------------------------

/** Frozen digests of `sha256("<phase>:<run key>")`, computed outside this repo. */
const FROZEN_PHASE_KEYS: Record<string, string> = {
  "discovery:run-2026-02-14T12:00:00Z": "7c1c287e3f5b606cfae32d7d14ce7ed62ccbdd3979882ccd816f4492e54a5af3",
  "canonical:run-2026-02-14T12:00:00Z": "09857caec90fc028a4a76d21bf007a11f6cc156f0c820e75b92a4ab8efd0908e",
  "discovery:canonical-000001": "db8e778f66f8a7f33af6a913a9574f91c30706054f437140b524fd76694aebc6",
  "canonical:canonical-000001": "24284a1d08b95b39c11573a8f4f1c1be15328929f3ce869004242a8df5cd37a3",
};

test("phase-keys: 4/4 parity vs the ported semantics, deterministic and phase-separated", async () => {
  for (const refreshRunId of ["run-2026-02-14T12:00:00Z", "canonical-000001"]) {
    for (const phase of ["discovery", "canonical"] as const) {
      const derived = await phaseRefreshRunKey(refreshRunId, phase);
      assert.match(derived, /^(discovery|canonical):[0-9a-f]{64}$/);
      // Frozen external digest AND an independent digest implementation
      // (node:crypto vs the ported crypto.subtle path) must both agree.
      assert.equal(derived, `${phase}:${FROZEN_PHASE_KEYS[`${phase}:${refreshRunId}`]}`);
      assert.equal(
        derived,
        `${phase}:${createHash("sha256").update(`${phase}:${refreshRunId}`).digest("hex")}`,
      );
      assert.equal(await phaseRefreshRunKey(refreshRunId, phase), derived, "not deterministic");
    }
    assert.notEqual(
      await phaseRefreshRunKey(refreshRunId, "discovery"),
      await phaseRefreshRunKey(refreshRunId, "canonical"),
      "phases are not separated",
    );
  }
});

// ---------------------------------------------------------------------------
// VAL-LIFE-041/042 at the RUNNER level: the CLI run key drives the claim
// ---------------------------------------------------------------------------

const RUNNER_MANIFEST = "manifests/mixed-review-status.json";

function runnerStub() {
  return createStubFetcher([
    {
      match: "boards-api.greenhouse.io/v1/boards/acme-health",
      respond: () => fixtureJsonResponse("providers/greenhouse.json"),
    },
    {
      match: "api.ashbyhq.com/posting-api/job-board/acme-labs",
      respond: () => fixtureJsonResponse("providers/ashby.json"),
    },
  ]);
}

test("runner replay: the same runKey is a NO-OP — no fetch, no DB or manifest write", async () => {
  const { driver, dispose } = await createTestDatabase();
  const directory = mkdtempSync(join(tmpdir(), "gji-ingest-manifest-"));
  try {
    const manifestPath = join(directory, "boards.json");
    copyFileSync(
      new URL("../fixtures/manifests/mixed-review-status.json", import.meta.url),
      manifestPath,
    );
    const stub = runnerStub();
    const first = await runIngestCycle({
      driver,
      runKey: "ingest:2026-09-23:11",
      manifestPath,
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-23T11:00:00.000Z"),
    });
    assert.equal(first.kind, "executed");
    const fetchCalls = stub.calls.length;
    assert.equal(fetchCalls, 2);

    // The write-back landed in the manifest file (decision #54).
    const writtenBack = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{
      board_id: string;
      last_fetched_at: string | null;
      last_status: string | null;
    }>;
    assert.deepEqual(
      writtenBack.map((entry) => [entry.board_id, entry.last_status]),
      [
        ["acme-health", "ok"],
        ["acme-labs", "ok"],
        ["acme-logistics", null],
        ["acme-retail", null],
      ],
    );
    assert.equal(writtenBack[0]?.last_fetched_at, "2026-09-23T11:00:00.000Z");
    const manifestBefore = readFileSync(manifestPath, "utf8");
    const mtimeBefore = statSync(manifestPath).mtimeMs;

    const before = await dumpRunState(driver);
    const replay = await runIngestCycle({
      driver,
      runKey: "ingest:2026-09-23:11",
      manifestPath,
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-23T11:30:00.000Z"),
    });
    assert.equal(replay.kind, "replayed");
    assert.deepEqual(replay.summary, first.summary, "the stored response body must replay verbatim");
    assert.equal(stub.calls.length, fetchCalls, "the replay fetched the board again");
    assert.deepEqual(await dumpRunState(driver), before, "the replay mutated the database");
    assert.equal(readFileSync(manifestPath, "utf8"), manifestBefore);
    assert.equal(statSync(manifestPath).mtimeMs, mtimeBefore, "the replay rewrote the manifest");
  } finally {
    await dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runner concurrency: a held cycle makes a concurrent same-key run duplicate_in_progress", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markInFlight = () => {};
    const inFlight = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });
    const stub = createStubFetcher([
      {
        match: "boards-api.greenhouse.io/v1/boards/acme-health",
        respond: async () => {
          markInFlight();
          await held;
          return fixtureJsonResponse("providers/greenhouse.json");
        },
      },
      {
        match: "api.ashbyhq.com/posting-api/job-board/acme-labs",
        respond: () => fixtureJsonResponse("providers/ashby.json"),
      },
    ]);
    const entries = manifestFixture(RUNNER_MANIFEST);
    const options = {
      driver,
      runKey: "ingest:2026-09-23:12",
      manifestEntries: entries,
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-23T12:00:00.000Z"),
    };

    const first = runIngestCycle(options);
    await inFlight;
    const second = await runIngestCycle(options);
    assert.equal(second.kind, "duplicate_in_progress");
    assert.equal(second.summary, null);

    release();
    assert.equal((await first).kind, "executed");
    const third = await runIngestCycle(options);
    assert.equal(third.kind, "replayed");
    // Work ran exactly once: two boards fetched once each, one run row.
    assert.equal(stub.calls.length, 2);
    assert.equal(await countRows(driver, "ingestion_runs"), 1);
  } finally {
    await dispose();
  }
});
