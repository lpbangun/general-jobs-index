import assert from "node:assert/strict";
import test from "node:test";
import type { D1Driver } from "../src/db/d1-driver";
import { runScheduledDiscoveryStep } from "../src/discovery/scheduler";
import { createTestDatabase } from "./helpers/d1";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("scheduler owns saveCycle through checkpoint readback before lease cleanup can reject and caller disposes D1", async () => {
  const database = await createTestDatabase();
  const enteredSave = deferred();
  const releaseSave = deferred();
  const saveDrained = deferred();
  const events: string[] = [];
  let pendingSave = false;
  let checkpointRead = false;
  const driver: D1Driver = {
    query: async <T>(sql: string, params: readonly unknown[] = []) => {
      const readback = pendingSave && sql.includes("FROM discovery_cycles");
      try {
        const rows = await database.driver.query<T>(sql, params);
        if (readback) { checkpointRead = true; events.push("save-readback-finished"); }
        return rows;
      } finally {
        if (readback) { pendingSave = false; saveDrained.resolve(); }
      }
    },
    run: async (sql, params = []) => {
      const saving = sql.includes("UPDATE discovery_cycles SET state=");
      if (saving) {
        pendingSave = true;
        events.push("save-start");
        enteredSave.resolve();
        await releaseSave.promise;
      }
      try { return await database.driver.run(sql, params); }
      catch (error) {
        if (saving) { pendingSave = false; saveDrained.resolve(); }
        throw error;
      }
    },
    batch: (statements) => database.driver.batch(statements),
  };
  const cleanupDriver: D1Driver = {
    ...driver,
    run: async () => {
      events.push("cleanup-start");
      throw new Error("injected_cleanup_failure");
    },
  };
  let invocation: Promise<unknown> | undefined;
  try {
    await database.driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=0 WHERE id=1");
    invocation = runScheduledDiscoveryStep({
      driver, cleanupDriver,
      cycleKey: "discovery:async-ownership",
      sourceReceipts: [],
      now: () => "2026-10-02T12:00:00.000Z",
      refreshApprovedBoards: async () => ({ status: "success" }),
    }).then(() => ({ resolved: true }), (error: unknown) => ({ error }));
    await Promise.race([enteredSave.promise, invocation.then(() => {
      if (!pendingSave) throw new Error("scheduler settled before entering the held save");
    })]);
    // Allow continuations of an un-awaited return to run, without wall-clock races.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ["save-start"], "finally must not run while owned persistence is suspended");
    releaseSave.resolve();
    const outcome = await invocation as { error?: Error };
    assert.match(outcome.error?.message ?? "", /injected_cleanup_failure/);
    assert.equal(checkpointRead, true);
    assert.equal(pendingSave, false);
    assert.deepEqual(events, ["save-start", "save-readback-finished", "cleanup-start"]);
  } finally {
    // Even on the red regression, explicitly drain the operation we held before disposal.
    releaseSave.resolve();
    await invocation;
    if (pendingSave) await saveDrained.promise;
    events.push("dispose-start");
    await database.dispose();
    events.push("dispose-finished");
    assert.equal(events.at(-1), "dispose-finished");
  }
});
