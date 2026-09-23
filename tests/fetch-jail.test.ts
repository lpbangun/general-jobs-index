import assert from "node:assert/strict";
import { test } from "node:test";
import { installFetchStub, installFetchThrower } from "./helpers/fetch-jail";

test("the fetch-thrower jail blocks outbound requests and records them", async () => {
  const before = globalThis.fetch;
  const jail = installFetchThrower();
  try {
    assert.notEqual(globalThis.fetch, before);
    await assert.rejects(
      () => fetch("https://boards-api.greenhouse.io/v1/boards/acme/jobs"),
      /fetch-thrower jail/
    );
    assert.deepEqual(jail.calls, ["https://boards-api.greenhouse.io/v1/boards/acme/jobs"]);
  } finally {
    jail.restore();
  }
  assert.equal(globalThis.fetch, before, "restore must put the original fetch back");
});

test("an instrumented global stub is reachable and records request urls", async () => {
  const stub = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as typeof fetch;
  const jail = installFetchStub(stub);
  try {
    const response = await fetch("https://fixture.invalid/board");
    assert.equal(response.status, 200);
    assert.deepEqual(jail.calls, ["https://fixture.invalid/board"]);
  } finally {
    jail.restore();
  }
});
