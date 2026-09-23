import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REFRESH_CONTRACT_VERSION,
  deployedSha,
  refreshEnvelope,
  refreshPreflight,
  summarizeDiscoveryReceipts,
  type DiscoverySourceReceipt,
} from "../src/lib/refresh-contract";

const setDeployedSha = (value: unknown) => {
  (globalThis as unknown as Record<string, unknown>).__DEPLOYED_SHA__ = value;
};
const clearDeployedSha = () => {
  delete (globalThis as unknown as Record<string, unknown>).__DEPLOYED_SHA__;
};

test("deployedSha requires a full 40-character Git SHA", () => {
  clearDeployedSha();
  assert.throws(() => deployedSha(), /A full deployed Git SHA is unavailable\./);
  try {
    setDeployedSha("0123456789abcdef0123456789abcdef01234567");
    assert.equal(deployedSha(), "0123456789abcdef0123456789abcdef01234567");
    setDeployedSha("0123456789ABCDEF0123456789ABCDEF01234567");
    assert.equal(deployedSha(), "0123456789ABCDEF0123456789ABCDEF01234567");
    setDeployedSha("0123456789abcdef0123456789abcdef0123456");
    assert.throws(() => deployedSha(), /A full deployed Git SHA is unavailable\./);
    setDeployedSha("z".repeat(40));
    assert.throws(() => deployedSha(), /A full deployed Git SHA is unavailable\./);
    setDeployedSha(42);
    assert.throws(() => deployedSha(), /A full deployed Git SHA is unavailable\./);
    setDeployedSha(undefined);
    assert.throws(() => deployedSha(), /A full deployed Git SHA is unavailable\./);
  } finally {
    clearDeployedSha();
  }
});

test("preflight advertises the ported mutation contract", () => {
  const revision = "a".repeat(40);
  assert.deepEqual(refreshPreflight(revision), {
    contract_version: REFRESH_CONTRACT_VERSION,
    deployed_sha: revision,
    mutation: {
      method: "POST",
      idempotency_header: "Idempotency-Key",
      phase_query: "phase",
      phases: ["discovery", "canonical"],
    },
    response_fields: [
      "contract_version",
      "deployed_sha",
      "run_key",
      "canonical",
      "discovery",
      "coverage",
      "source_receipts",
    ],
  });
  assert.equal(refreshPreflight(revision).contract_version, "1.0");
  try {
    setDeployedSha("b".repeat(40));
    assert.equal(refreshPreflight().deployed_sha, "b".repeat(40));
  } finally {
    clearDeployedSha();
  }
});

test("the refresh envelope carries receipts for both lanes", () => {
  const receipts: DiscoverySourceReceipt[] = [
    { source_id: "s-1", access_mode: "robots", status: "completed", fetched: true, discovered_count: 3 },
  ];
  const envelope = refreshEnvelope({
    runKey: "run-0009",
    canonical: { sources: [{ provider: "ashby" }], totals: { fetched: 1 } },
    discovery: { receipts, leads: 2 },
    coverage: { us_openings: 5 },
    revision: "c".repeat(40),
  });
  assert.equal(envelope.contract_version, "1.0");
  assert.equal(envelope.deployed_sha, "c".repeat(40));
  assert.equal(envelope.run_key, "run-0009");
  assert.deepEqual(envelope.canonical, { sources: [{ provider: "ashby" }], totals: { fetched: 1 } });
  assert.deepEqual(envelope.discovery, { receipts, leads: 2 });
  assert.deepEqual(envelope.coverage, { us_openings: 5 });
  assert.deepEqual(envelope.source_receipts, {
    canonical: [{ provider: "ashby" }],
    discovery: receipts,
  });
});

test("the envelope defaults missing receipt lanes to empty arrays", () => {
  const envelope = refreshEnvelope({
    runKey: "run-0010",
    canonical: { totals: { fetched: 0 } },
    discovery: { leads: 0 },
    coverage: {},
    revision: "d".repeat(40),
  });
  assert.deepEqual(envelope.source_receipts, { canonical: [], discovery: [] });
});

test("discovery receipts reconcile configured, fetched, and terminal counts", () => {
  const receipts: DiscoverySourceReceipt[] = [
    { source_id: "a", access_mode: "robots", status: "completed", fetched: true, discovered_count: 1 },
    { source_id: "b", access_mode: "robots", status: "completed", fetched: true, discovered_count: 2 },
    { source_id: "c", access_mode: "manual", status: "manual", fetched: false, discovered_count: 0 },
    { source_id: "d", access_mode: "robots", status: "blocked", fetched: false, discovered_count: 0 },
    { source_id: "e", access_mode: "robots", status: "failed", fetched: true, discovered_count: 0, error: "boom" },
  ];
  assert.deepEqual(summarizeDiscoveryReceipts(receipts), {
    configured: 5,
    fetched: 3,
    manual: 1,
    blocked: 1,
    failed: 1,
    completed: 2,
    reconciled: true,
  });
  assert.deepEqual(summarizeDiscoveryReceipts([]), {
    configured: 0,
    fetched: 0,
    manual: 0,
    blocked: 0,
    failed: 0,
    completed: 0,
    reconciled: true,
  });
});

test("receipts that disagree with their status flags are unreconciled", () => {
  const completedWithoutFetch = summarizeDiscoveryReceipts([
    { source_id: "a", access_mode: "robots", status: "completed", fetched: false, discovered_count: 1 },
  ]);
  assert.equal(completedWithoutFetch.reconciled, false);

  const manualWithFetch = summarizeDiscoveryReceipts([
    { source_id: "a", access_mode: "manual", status: "manual", fetched: true, discovered_count: 0 },
  ]);
  assert.equal(manualWithFetch.reconciled, false);

  // The ported contract treats a non-fetched terminal failure as reconciled:
  // it is counted in `failed`, never in `fetched`.
  const failedWithoutFetch = summarizeDiscoveryReceipts([
    { source_id: "a", access_mode: "robots", status: "failed", fetched: false, discovered_count: 0 },
  ]);
  assert.equal(failedWithoutFetch.reconciled, true);
  assert.equal(failedWithoutFetch.failed, 1);
  assert.equal(failedWithoutFetch.fetched, 0);
});
