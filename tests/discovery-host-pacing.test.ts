import assert from "node:assert/strict";
import { test } from "node:test";
import { paceReviewedHost } from "../src/discovery/host-pacing";

test("reviewed host pacing serializes concurrent requests and holds the one-RPS ceiling", async () => {
  const hostname = `host-pacing-${Date.now()}.example`;
  const starts: number[] = [];
  let active = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    await paceReviewedHost(hostname, 1);
    starts.push(Date.now());
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
  }));
  starts.sort((left, right) => left - right);
  assert.equal(starts.length, 3);
  assert.ok(starts[1]! - starts[0]! >= 900, "same-host fetches are separated by at least the one-RPS interval");
  assert.ok(starts[2]! - starts[1]! >= 900, "queued callers do not bypass the host-wide cadence");
  assert.equal(peak, 1, "only one same-host request can be in flight from this scheduler instance");
});
