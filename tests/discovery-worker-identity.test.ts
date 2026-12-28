import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { verifyWorkerIdentity, verifyDeployedPilotWorker, type DiscoveryPilotEnvelope } from "../src/discovery/pilot";
import { createServeFixture, FIXTURE_DEPLOYED_SHA, type ServeFixture } from "./helpers/serve";
import { installFetchThrower } from "./helpers/fetch-jail";

const CONTENT = "d".repeat(64);
const BUNDLE = "e".repeat(64);
const target: DiscoveryPilotEnvelope["target"] = {
  account_id: "b".repeat(32), database_name: "general-jobs-index",
  database_id: "c91f7a0a-9609-4f74-b65a-a0a3c1f8ebe1",
  worker_url: "https://general-jobs-index.lpbangun.workers.dev",
  base_git_sha: FIXTURE_DEPLOYED_SHA, source_content_sha256: CONTENT,
  candidate_bundle_sha256: BUNDLE, policy_sha256: "f".repeat(64),
  source_receipts_sha256: "a".repeat(64),
};
const globals = globalThis as unknown as Record<string, unknown>;
const previous = [globals.__DEPLOYED_CONTENT_SHA256__, globals.__DEPLOYED_BUNDLE_SHA256__];
const jail = installFetchThrower();
let fixture: ServeFixture;
let response: { data: Record<string, unknown> };
before(async () => {
  fixture = await createServeFixture({ lifecycle: false, corpus: false });
  globals.__DEPLOYED_CONTENT_SHA256__ = CONTENT;
  globals.__DEPLOYED_BUNDLE_SHA256__ = BUNDLE;
  const result = await fixture.call("/api/v1/coverage");
  assert.equal(result.status, 200);
  response = result.json();
});
after(async () => {
  globals.__DEPLOYED_CONTENT_SHA256__ = previous[0];
  globals.__DEPLOYED_BUNDLE_SHA256__ = previous[1];
  await fixture?.dispose();
  assert.equal(jail.calls.length, 0);
  jail.restore();
});

test("activation identity accepts the real coverage handler's public envelope", async () => {
  assert.equal(response.data.coverage, undefined, "public coverage is direct data, not an internal result wrapper");
  assert.equal(response.data.deployed_sha, target.base_git_sha);
  assert.equal(response.data.deployed_content_sha256, CONTENT);
  assert.equal(response.data.deployed_bundle_sha256, BUNDLE);
  assert.doesNotThrow(() => verifyWorkerIdentity(response, target));
  let calls = 0;
  await verifyDeployedPilotWorker({ target } as DiscoveryPilotEnvelope, (async (input) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.pathname, "/api/v1/coverage");
    const result = await fixture.call(url.pathname);
    return new Response(result.body, { status: result.status, headers: result.headers });
  }) as typeof fetch);
  assert.equal(calls, 1);
});

for (const field of ["deployed_sha", "deployed_content_sha256", "deployed_bundle_sha256"]) {
  test(`activation still refuses ${field} missing or mismatched on real coverage`, () => {
    const missing = { ...response.data }; delete missing[field];
    for (const data of [missing, { ...response.data, [field]: "0".repeat(field === "deployed_sha" ? 40 : 64) }]) {
      assert.throws(() => verifyWorkerIdentity({ ...response, data }, target), /activation_worker_identity_mismatch/);
    }
  });
}

test("activation refuses synthetic nested/internal coverage and malformed envelopes", () => {
  for (const raw of [null, {}, { data: null }, { data: { coverage: response.data } }, { coverage: response.data }]) {
    assert.throws(() => verifyWorkerIdentity(raw, target), /activation_worker_identity_mismatch/);
  }
});
