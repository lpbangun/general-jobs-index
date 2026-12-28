import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestDatabase } from "./helpers/d1";
import { discoveryFixtureJson } from "./helpers/discovery";
import { loadSourceReceipts } from "../src/discovery/sources";
import { runOneDiscoveryOperation } from "../src/discovery/scheduler";
import {
  parseDiscoveryRequest,
  isLaunchRegistryEmployer,
  claimNextDiscoveryOperation,
  completeDiscoveryOperation,
  persistReviewedSourceReceipts,
  readDiscoveryOperation,
  requestDiscoveryStop,
  submitDiscoveryOperation,
} from "../src/discovery/operations";
import {
  assertLaunchRegistryIntegrity,
  LAUNCH_REGISTRY_APPROVED_COUNT,
  LAUNCH_REGISTRY_CONTENT_SHA256,
  LAUNCH_REGISTRY_IDENTITY_COUNT,
  LAUNCH_REGISTRY_MANIFEST_SHA256,
  LAUNCH_REGISTRY_PENDING_COUNT,
} from "../src/discovery/launch-registry";

const NOW = "2026-09-30T12:00:00.000Z";
const PUBLIC_SOURCE = "remoteok-api";
const DENIED_SOURCE = "dol-oflc-lca-disclosure";
const request = (source = PUBLIC_SOURCE, criteria: Record<string, string> = { status: "open" }) => ({
  criteria,
  sources: [source],
  max_operations: 1,
});

async function seedSources(driver: Parameters<typeof persistReviewedSourceReceipts>[0]) {
  const receipts = loadSourceReceipts("manifest/sources.json");
  await persistReviewedSourceReceipts(driver, receipts as unknown as Record<string, unknown>[], NOW);
}

test("discovery request parser is structured-only and refuses arbitrary targets/unsupported constraints", () => {
  assert.deepEqual(parseDiscoveryRequest({ natural_language: "find more nursing jobs" }), {
    ok: false,
    failure: {
      status: 400,
      code: "unknown_parameter",
      message: 'Unknown discovery request parameter "natural_language".',
    },
  });
  assert.equal(parseDiscoveryRequest({ ...request(), upstream_url: "http://127.0.0.1/" }).ok, false);
  const callerTarget = parseDiscoveryRequest({ ...request(), upstream_fixture: "redirect-to-private" });
  assert.equal(callerTarget.ok, false);
  if (!callerTarget.ok) assert.equal(callerTarget.failure.code, "ssrf_refused");
  const unsupported = parseDiscoveryRequest({ criteria: { sector: "Healthcare", employer_size: "small" }, sources: [PUBLIC_SOURCE] });
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.failure.code, "unknown_parameter");
  const hiddenSource = parseDiscoveryRequest({ ...request(), sources: [PUBLIC_SOURCE, "dol-oflc-lca-disclosure"], max_operations: 1 });
  assert.equal(hiddenSource.ok, false, "max_operations cannot silently omit a requested source");
});

test("idempotency reuses terminal safe-disabled operations and rejects key/body conflicts", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    const body = request();
    const first = await submitDiscoveryOperation(driver, body, "client-a", "dedupe-1", NOW);
    assert.equal(first.status, 202);
    if (first.status !== 202) return;
    assert.equal(first.operation.state, "refused");
    assert.match(first.operation.refusals[0]?.verbatim ?? "", /disabled/);
    const replay = await submitDiscoveryOperation(driver, body, "client-a", "dedupe-1", NOW);
    assert.equal(replay.status, 202);
    if (replay.status !== 202) return;
    assert.equal(replay.replayed, true);
    assert.equal(replay.operation.operation_id, first.operation.operation_id);
    const conflict = await submitDiscoveryOperation(driver, request(PUBLIC_SOURCE, { q: "changed" }), "client-a", "dedupe-1", NOW);
    assert.equal(conflict.status, 409);
    const stored = await readDiscoveryOperation(driver, first.operation.operation_id);
    assert.equal(stored?.state, "refused");
    const [count] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_operations");
    assert.equal(Number(count?.count), 1);
  } finally {
    await dispose();
  }
});

test("idempotency replay cannot bypass the per-client HTTP admission quota", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    const limits = { perClientPerMinute: 2, globalPerMinute: 10 };
    const first = await submitDiscoveryOperation(driver, request(), "replay-limited", "replay-key", NOW, limits);
    const second = await submitDiscoveryOperation(driver, request(), "replay-limited", "replay-key", NOW, limits);
    const third = await submitDiscoveryOperation(driver, request(), "replay-limited", "replay-key", NOW, limits);
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    if (second.status === 202) assert.equal(second.replayed, true);
    assert.equal(third.status, 429);
    if (third.status === 429) assert.equal(third.failure.code, "client_rate_limited");
  } finally {
    await dispose();
  }
});

test("permission refusal preserves the source denial verbatim and never needs an upstream transport", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    const result = await submitDiscoveryOperation(driver, request(DENIED_SOURCE), "client-b", null, NOW);
    assert.equal(result.status, 202);
    if (result.status !== 202) return;
    assert.equal(result.operation.state, "refused");
    assert.ok(result.operation.refusals.some((refusal) =>
      refusal.source_id === DENIED_SOURCE && /awaiting permission.*never fetched/.test(refusal.verbatim),
    ));
  } finally {
    await dispose();
  }
});

test("an altered partial source mirror fails full receipt checksum validation", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    const [row] = await driver.query<{ receipt_json: string }>(
      "SELECT receipt_json FROM discovery_source_receipts WHERE source_id=?", [PUBLIC_SOURCE],
    );
    const receipt = JSON.parse(row!.receipt_json) as Record<string, unknown>;
    receipt.reviewed_by = "modified mirror";
    await driver.run("UPDATE discovery_source_receipts SET receipt_json=? WHERE source_id=?", [JSON.stringify(receipt), PUBLIC_SOURCE]);
    const result = await submitDiscoveryOperation(driver, request(), "client-c", null, NOW);
    assert.equal(result.status, 202);
    if (result.status !== 202) return;
    assert.equal(result.operation.state, "refused");
    assert.equal(result.operation.refusals[0]?.reason, "invalid_receipt");
    assert.match(result.operation.refusals[0]?.verbatim ?? "", /checksum/);
  } finally {
    await dispose();
  }
});

test("per-client and global request budgets are atomic across concurrent submissions", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    const competing = await Promise.all(Array.from({ length: 8 }, () =>
      submitDiscoveryOperation(driver, request(), "same-client", "same-key", NOW, { perClientPerMinute: 3, globalPerMinute: 20 }),
    ));
    const accepted = competing.filter((result) => result.status === 202);
    assert.equal(accepted.length, 3, "idempotent contenders still consume the public per-client request ceiling");
    const ids = new Set(accepted.map((result) => result.status === 202 ? result.operation.operation_id : ""));
    assert.equal(ids.size, 1, "concurrent idempotent callers cannot create two operations");
    const [single] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_operations");
    assert.equal(Number(single?.count), 1);
    const [attempts] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_http_request_attempts");
    assert.equal(Number(attempts?.count), 3, "every accepted replay has a durable attempt reservation");
  } finally {
    await dispose();
  }

  const second = await createTestDatabase();
  try {
    await seedSources(second.driver);
    const perClient = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      submitDiscoveryOperation(second.driver, request(PUBLIC_SOURCE, { q: `job ${index}` }), "limited-client", null, NOW, { perClientPerMinute: 3, globalPerMinute: 20 }),
    ));
    assert.equal(perClient.filter((result) => result.status === 202).length, 3);
    assert.equal(perClient.filter((result) => result.status === 429).length, 2);

    const global = await Promise.all(Array.from({ length: 4 }, (_, index) =>
      submitDiscoveryOperation(second.driver, request(PUBLIC_SOURCE, { q: `global ${index}` }), `client-${index}`, null, NOW, { perClientPerMinute: 20, globalPerMinute: 2 }),
    ));
    assert.equal(global.filter((result) => result.status === 202).length, 0, "existing writes already filled the shared limit");
    assert.ok(global.every((result) => result.status === 429));
  } finally {
    await second.dispose();
  }
});

test("operation lease takeover fences expired owners from renewal and terminal completion", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1 WHERE id=1");
    const submitted = await submitDiscoveryOperation(driver, request(), "lease-client", "lease-key", NOW);
    assert.equal(submitted.status, 202);
    const first = await claimNextDiscoveryOperation(driver, NOW, 1_000);
    assert.ok(first?.lease_token);
    const expiredAt = "2026-09-30T12:00:01.001Z";
    const successor = await claimNextDiscoveryOperation(driver, expiredAt, 1_000);
    assert.ok(successor?.lease_token);
    assert.notEqual(first!.lease_token, successor!.lease_token);
    assert.equal(await completeDiscoveryOperation(driver, first!.operation_id, first!.lease_token, {
      state: "completed", stage: "stale-owner",
    }, expiredAt), false);
    assert.equal(await completeDiscoveryOperation(driver, successor!.operation_id, successor!.lease_token, {
      state: "completed", stage: "successor",
    }, "2026-09-30T12:00:01.002Z"), true);
    const operation = await readDiscoveryOperation(driver, successor!.operation_id);
    assert.equal(operation?.state, "completed");
    assert.equal(operation?.stage, "successor");
  } finally {
    await dispose();
  }
});

test("a stop requested during an in-flight source prevents the next fetch, candidate persistence and completion as success", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1 WHERE id=1");
    const submitted = await submitDiscoveryOperation(driver, {
      ...request(), sources: [PUBLIC_SOURCE, "himalayas-remote-jobs"],
    }, "stop-in-flight", "stop-in-flight-key", NOW);
    assert.equal(submitted.status, 202);
    if (submitted.status !== 202) return;
    const requests: string[] = [];
    const remoteOk = JSON.stringify(discoveryFixtureJson("providers/remoteok.json"));
    const himalayas = JSON.stringify(discoveryFixtureJson("providers/himalayas.json"));
    const result = await runOneDiscoveryOperation(driver, {
      now: () => NOW,
      transport: {
        requests,
        async get(url) {
          requests.push(url);
          await requestDiscoveryStop(driver, submitted.operation.operation_id, "2026-09-30T12:00:01.000Z");
          return { status: 200, body: url.includes("remoteok") ? remoteOk : himalayas };
        },
      },
    });
    assert.equal(result?.state, "stopped");
    assert.equal(requests.length, 1, "the second source observes the fresh durable stop before fetching");
    const [candidates] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_candidates");
    assert.equal(Number(candidates?.count), 0, "the in-flight source result is not persisted after the stop");
  } finally {
    await dispose();
  }
});

test("the frozen all-127 launch registry excludes both pending names and approved employer domains", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const integrity = await assertLaunchRegistryIntegrity(driver);
    assert.deepEqual(integrity, {
      total: LAUNCH_REGISTRY_IDENTITY_COUNT,
      approved: LAUNCH_REGISTRY_APPROVED_COUNT,
      pending: LAUNCH_REGISTRY_PENDING_COUNT,
      manifest_sha256: LAUNCH_REGISTRY_MANIFEST_SHA256,
      content_sha256: LAUNCH_REGISTRY_CONTENT_SHA256,
    });
    const [count] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_launch_registry");
    const [metadataCount] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_launch_registry_metadata");
    const [metadata] = await driver.query<{ approved: number; pending: number; hash_count: number; missing_hashes: number }>(
      `SELECT SUM(CASE WHEN review_status='approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN review_status='pending' THEN 1 ELSE 0 END) AS pending,
        COUNT(DISTINCT manifest_sha256) AS hash_count,
        SUM(CASE WHEN manifest_sha256<>? THEN 1 ELSE 0 END) AS missing_hashes
       FROM discovery_launch_registry_metadata`, [LAUNCH_REGISTRY_MANIFEST_SHA256],
    );
    assert.equal(Number(count?.count), 127);
    assert.equal(Number(metadataCount?.count), 127);
    assert.deepEqual({ approved: Number(metadata?.approved), pending: Number(metadata?.pending),
      hash_count: Number(metadata?.hash_count), missing_hashes: Number(metadata?.missing_hashes) },
    { approved: 39, pending: 88, hash_count: 1, missing_hashes: 0 });
    assert.equal(await isLaunchRegistryEmployer(driver, "carewell.com", "an unrelated display name"), true);
    assert.equal(await isLaunchRegistryEmployer(driver, "", "Flow Traders"), true,
      "the pending launch cohort is checked by normalized employer name even without a domain");
    assert.equal(await isLaunchRegistryEmployer(driver, "https://www.carewell.com/careers", "Unrelated display name"), true,
      "the www/URL domain alias still maps to the canonical frozen employer identity");
    assert.equal(await isLaunchRegistryEmployer(driver, "", " CAREWELL! "), true,
      "punctuation/case employer aliases are normalized against the launch identity");
    assert.equal(await isLaunchRegistryEmployer(driver, "new-employer.example", "New Employer"), false);
  } finally {
    await dispose();
  }
});

test("launch exclusion fails closed when any frozen registry hash is drifted", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await driver.run("UPDATE discovery_launch_registry_metadata SET manifest_sha256=? WHERE manifest_index=127", ["0".repeat(64)]);
    await assert.rejects(
      isLaunchRegistryEmployer(driver, "new-employer.example", "New Employer"),
      /launch_registry_baseline_integrity_failed/,
    );
  } finally {
    await dispose();
  }
});

test("launch exclusion fails closed when frozen statuses drift but cohort totals remain unchanged", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await driver.run("UPDATE discovery_launch_registry_metadata SET review_status='pending' WHERE manifest_index=1");
    await driver.run("UPDATE discovery_launch_registry_metadata SET review_status='approved' WHERE manifest_index=2");
    await assert.rejects(
      isLaunchRegistryEmployer(driver, "new-employer.example", "New Employer"),
      /launch_registry_baseline_integrity_failed/,
    );
  } finally {
    await dispose();
  }
});

test("launch exclusion fails closed when both copies of a frozen identity drift", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await driver.run("UPDATE discovery_launch_registry SET employer_key='changed identity' WHERE manifest_index=1");
    await driver.run("UPDATE discovery_launch_registry_metadata SET employer_key='changed identity' WHERE manifest_index=1");
    await assert.rejects(
      isLaunchRegistryEmployer(driver, "new-employer.example", "New Employer"),
      /launch_registry_baseline_integrity_failed/,
    );
  } finally {
    await dispose();
  }
});

test("operation persistence stops at the durable retained-row ceiling", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    await driver.run("UPDATE discovery_control SET max_retained_operations=1 WHERE id=1");
    const first = await submitDiscoveryOperation(driver, request(PUBLIC_SOURCE, { q: "first" }), "client-storage", null, NOW);
    const second = await submitDiscoveryOperation(driver, request(PUBLIC_SOURCE, { q: "second" }), "client-storage", null, NOW);
    assert.equal(first.status, 202);
    assert.equal(second.status, 429);
    if (second.status === 429) assert.equal(second.failure.code, "operation_storage_full");
    const [count] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_operations");
    assert.equal(Number(count?.count), 1);
  } finally {
    await dispose();
  }
});

test("stop requests are durable and terminal operation status reads do not execute work", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await seedSources(driver);
    await driver.run("UPDATE discovery_control SET automation_enabled=1 WHERE id=1");
    const result = await submitDiscoveryOperation(driver, request(), "client-stop", "stop-key", NOW);
    assert.equal(result.status, 202);
    if (result.status !== 202) return;
    assert.equal(result.operation.state, "queued");
    const stopped = await requestDiscoveryStop(driver, result.operation.operation_id, "2026-09-30T12:00:01.000Z");
    assert.equal(stopped?.state, "queued");
    assert.equal(stopped?.stop_requested, true);
    const [runs] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_cycles");
    assert.equal(Number(runs?.count), 0);
  } finally {
    await dispose();
  }
});
