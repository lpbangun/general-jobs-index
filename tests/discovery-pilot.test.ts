import "./helpers/native-network-jail.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalEndpoint } from "../src/lib/ats-adapters";
import {
  DISCOVERY_ADMISSION_POLICY_VERSION,
  admitVerifiedCandidates,
  grantDiscoveryAdmissionPolicy,
  validateAdmissionPolicy,
  type ProviderAdmissionRule,
} from "../src/discovery/admission";
import {
  assertPilotActivationControl,
  assertPilotSourceReceiptsSynced,
  configuredD1Target,
  initializePilotBudget,
  finalizePilotWindow,
  parseDiscoveryPilotEnvelope,
  setPilotWindowActive,
  PILOT_AUTHORIZED_ACTIONS,
  PILOT_DATABASE_NAME,
  PILOT_WORKER_URL,
  runCadencedDiscoveryPilot,
  verifyRemotePilotTarget,
} from "../src/discovery/pilot";
import { parsePilotArgs, runRemoteDiscoveryPilot } from "../src/discovery/pilot-cli";
import { assertPilotCollectionTime, pilotCollectionDeadlineMs } from "../src/discovery/pilot-deadline";
import { runSupervisedLivePilot, type OwnedPilotProcess } from "../src/discovery/live-pilot-supervisor";
import { runIndependentPilotStop } from "../src/discovery/pilot-stop-cli";
import { MeteredPilotD1Driver } from "../src/discovery/pilot-meter";
import { PilotEmergencyJournal } from "../src/discovery/pilot-emergency-journal";
import { canonicalJson, persistReviewedSourceReceipts, recordDiscoveryCandidate, submitDiscoveryOperation } from "../src/discovery/operations";
import { loadManifest, type ManifestBoard } from "../src/ingest/manifest";
import type { SourceCollector } from "../src/discovery/collectors";
import { runOneDiscoveryOperation, runScheduledDiscoveryStep, runScheduledLocalCycle } from "../src/discovery/scheduler";
import { createTestDatabase } from "./helpers/d1";
import type { SourceReceipt } from "../src/discovery/types";
import { MiniflareD1Driver, WranglerRemoteDriver, type D1Driver } from "../src/db/d1-driver";

const NOW = "2026-09-01T00:00:00.000Z";
const WORKER_SHA = "a".repeat(40);
const SOURCE_CONTENT_SHA256 = "d".repeat(64);
const CANDIDATE_BUNDLE_SHA256 = "e".repeat(64);
const ACCOUNT_ID = "b".repeat(32);
const DATABASE_ID = "c91f7a0a-9609-4f74-b65a-a0a3c1f8ebe1";
const POLICY_SOURCE_ID = "pilot-fixture-cleared-source";
const RECEIPT: SourceReceipt = {
  source_id: POLICY_SOURCE_ID,
  kind: "cleared_index",
  url: "https://pilot-fixture.example/index.json",
  robots_url: "https://pilot-fixture.example/robots.txt",
  terms_url: "https://pilot-fixture.example/terms",
  access_mode: "public_page",
  reviewed_by: "fixture-reviewer",
  reviewed_at: "2026-08-01T00:00:00.000Z",
};
const METADATA_FIELDS: ProviderAdmissionRule["permitted_fields"] = ["apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title"];
const EVIDENCE_RULE = "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot";
const ORIGIN = new URL(canonicalEndpoint("greenhouse", "pilot-policy-probe")).origin;
const PROVIDER_RULE: ProviderAdmissionRule = {
  api_scope: "canonical_public_job_postings",
  api_origin: ORIGIN,
  robots_url: `${ORIGIN}/robots.txt`,
  terms_url: "https://greenhouse.example/terms",
  redistribution: "metadata_only",
  permitted_fields: METADATA_FIELDS,
  evidence_rule: EVIDENCE_RULE,
  max_rps: 0.5,
  honor_retry_after: true,
};
const POLICY = {
  version: DISCOVERY_ADMISSION_POLICY_VERSION,
  max_admissions_per_cycle: 1,
  minimum_us_eligible_jobs: 1,
  permitted_sources: [POLICY_SOURCE_ID],
  permitted_providers: ["greenhouse"],
  provider_rules: { greenhouse: PROVIDER_RULE },
};
const POLICY_SHA256 = createHash("sha256").update(canonicalJson(validateAdmissionPolicy(POLICY))).digest("hex");
const UNLISTED_RECEIPT: SourceReceipt = {
  ...RECEIPT,
  source_id: "synced-but-not-permitted",
  url: "https://unlisted-source.example/jobs.json",
  robots_url: "https://unlisted-source.example/robots.txt",
  terms_url: "https://unlisted-source.example/terms",
};
const SOURCE_RECEIPTS = [RECEIPT];
const SOURCE_RECEIPTS_SHA256 = createHash("sha256").update(canonicalJson(SOURCE_RECEIPTS)).digest("hex");

function scopedEnvelope(sourceReceipts: readonly SourceReceipt[], maxCycles = 1) {
  const ordered = [...sourceReceipts].sort((left, right) => left.source_id.localeCompare(right.source_id));
  const sourceReceiptsSha256 = createHash("sha256").update(canonicalJson(ordered)).digest("hex");
  const base = envelope();
  return envelope({
    target: { ...base.target, source_receipts_sha256: sourceReceiptsSha256 },
    ...(maxCycles === 1 ? {
      window: { duration_seconds: 300, interval_seconds: 300, max_cycles: 1 },
      budgets: {
        ...base.budgets,
        max_total_requests: base.budgets.max_requests_per_cycle,
        max_total_bytes: base.budgets.max_bytes_per_cycle,
        max_total_runtime_ms: base.budgets.max_runtime_ms,
        max_total_candidates: base.budgets.max_candidates_per_cycle,
        max_total_admissions: POLICY.max_admissions_per_cycle,
        max_total_operations: 0,
      },
    } : { window: base.window, budgets: base.budgets }),
  });
}

async function scopeFixtureDatabase(sourceReceipts: readonly SourceReceipt[]) {
  const database = await createTestDatabase();
  await persistReviewedSourceReceipts(database.driver,
    sourceReceipts as unknown as Record<string, unknown>[], NOW);
  await grantDiscoveryAdmissionPolicy(database.driver, POLICY, "fixture reviewer", NOW);
  await database.driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, stopped=0 WHERE id=1");
  return database;
}

function sourceCollectors(): Record<string, SourceCollector> {
  return Object.fromEntries([RECEIPT, UNLISTED_RECEIPT].map((receipt) => [receipt.source_id,
    async (input: SourceReceipt, transport: Parameters<SourceCollector>[1]) => {
      await transport.get(input.url);
      return [];
    },
  ]));
}

function oneApprovedGreenhouseManifestBoard(): ManifestBoard {
  const entry = loadManifest("manifest/boards.json").find((board) =>
    board.review_status === "approved" && board.provider === "greenhouse");
  assert.ok(entry, "the baseline manifest contains an approved Greenhouse board");
  return entry;
}

async function admitSyntheticPilotBoard(driver: Parameters<typeof grantDiscoveryAdmissionPolicy>[0]) {
  const boardId = "industry-01";
  const domain = "industry-01.example";
  await recordDiscoveryCandidate(driver, {
    candidate_id: "pilot-policy-bound-net-new-candidate",
    lead_id: "pilot-policy-bound-net-new-lead",
    source_id: POLICY_SOURCE_ID,
    evidence_url: "https://pilot-fixture.example/leads/industry-01",
    employer: "Synthetic Pilot Net-New Employer",
    domain,
    sector: "healthcare",
    provider: "greenhouse",
    board_id: boardId,
    careers_url: `https://boards.greenhouse.io/${boardId}`,
    resolution_state: "resolved",
    verification_state: "not_checked",
    admission_state: "awaiting_receipt",
    evidence: { links: [`https://boards.greenhouse.io/${boardId}`, `https://${domain}/careers`] },
    seen_at: NOW,
  });
  const result = await admitVerifiedCandidates(driver, NOW,
    { maxRequests: 2, maxBytes: 10_000, maxRuntimeMs: 30_000 },
    { verify: async (board, _rule, _allowance, observedAt, ensureActive) => {
      assert.equal(board.provider, "greenhouse");
      await ensureActive(1, 512);
      return {
        verified: true,
        endpoint: canonicalEndpoint(board.provider, board.board_id),
        jobs: 2,
        requests: 1,
        bytes: 512,
        observed_at: observedAt,
      };
    } });
  assert.deepEqual(result.admissions.map((item) => [item.provider, item.board_id, item.source_id]),
    [["greenhouse", boardId, POLICY_SOURCE_ID]]);
  return { boardId, domain };
}

function nativeNetworkCalls(): string[] {
  const jail = Reflect.get(globalThis, Symbol.for("gji.test.native-network-jail")) as { calls?: string[] } | undefined;
  assert.ok(jail?.calls, "the native network jail is installed for this test");
  return jail.calls;
}

function envelope(overrides: Record<string, unknown> = {}) {
  return parseDiscoveryPilotEnvelope({
    format: "gji.discovery.pilot.v3",
    approval: {
      status: "approved",
      reference: "fixture approval only",
      approved_by: "fixture reviewer",
      approved_at: "2026-08-31T23:59:00.000Z",
    },
    actions: [...PILOT_AUTHORIZED_ACTIONS],
    admission_policy: POLICY,
    supplemental_source_receipts: [],
    target: {
      account_id: ACCOUNT_ID,
      database_name: PILOT_DATABASE_NAME,
      database_id: DATABASE_ID,
      worker_url: PILOT_WORKER_URL,
      base_git_sha: WORKER_SHA,
      source_content_sha256: SOURCE_CONTENT_SHA256,
      candidate_bundle_sha256: CANDIDATE_BUNDLE_SHA256,
      policy_sha256: POLICY_SHA256,
      source_receipts_sha256: SOURCE_RECEIPTS_SHA256,
    },
    window: { duration_seconds: 900, interval_seconds: 300, max_cycles: 3 },
    budgets: {
      max_requests_per_cycle: 10,
      max_bytes_per_cycle: 10_000_000,
      max_runtime_ms: 600_000,
      max_candidates_per_cycle: 5,
      max_operations_per_tick: 0,
      max_total_requests: 30,
      max_total_bytes: 30_000_000,
      max_total_runtime_ms: 1_800_000,
      max_total_candidates: 15,
      max_total_admissions: 3,
      max_total_operations: 0,
      max_remote_db_calls: 10_000,
      max_remote_db_command_bytes: 100_000_000,
      max_remote_db_result_bytes: 100_000_000,
      max_client_requests_per_minute: 5,
      max_global_requests_per_minute: 50,
      max_concurrent_pilots: 1,
      max_concurrent_operations: 1,
      max_concurrent_requests_per_host: 1,
      max_host_requests_per_second: 1,
      max_storage_bytes: 100_000_000,
      max_retained_candidates: 100_000,
      max_retained_admissions: 100_000,
      max_retained_denials: 100_000,
      max_retained_operations: 10_000,
      max_retained_cycles: 10_000,
      max_retained_signals: 100_000,
      max_retained_size_evidence: 10_000,
    },
    ...overrides,
  });
}

async function activatedFixtureDatabase() {
  const database = await createTestDatabase();
  await persistReviewedSourceReceipts(database.driver, [RECEIPT as unknown as Record<string, unknown>], NOW);
  await grantDiscoveryAdmissionPolicy(database.driver, POLICY, "fixture reviewer", NOW);
  await database.driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, stopped=0 WHERE id=1");
  return database;
}

const emergencyRoots = new WeakMap<TestContext, string>();
async function testMeter(t: TestContext, driver: D1Driver, activationSha256: string,
  inputEnvelope: ReturnType<typeof envelope>, startingResultBytes = 0) {
  let root = emergencyRoots.get(t);
  if (!root) {
    root = await mkdtemp(join(tmpdir(), "gji-emergency-issuance-"));
    emergencyRoots.set(t, root);
    t.after(() => rm(root!, { recursive: true, force: true }));
  }
  const journal = PilotEmergencyJournal.open(process.cwd(), inputEnvelope, activationSha256, { root, enroll: true });
  journal.markReady(); // Fixture initialization already booked the real D1 escrow.
  return new MeteredPilotD1Driver(driver, activationSha256, inputEnvelope, startingResultBytes, journal);
}

test("activation envelope binds the exact candidate, permissions, actions, cadence, cumulative budgets, and retention ceilings", () => {
  const parsed = envelope();
  assert.equal(parsed.target.database_id, DATABASE_ID);
  assert.equal(parsed.target.source_content_sha256, SOURCE_CONTENT_SHA256);
  assert.equal(parsed.target.policy_sha256, POLICY_SHA256);
  assert.equal(parsed.window.max_cycles, 3);
  assert.throws(() => envelope({ window: { duration_seconds: 300, interval_seconds: 300, max_cycles: 3 } }), /window_invalid/);
  assert.throws(() => envelope({ budgets: { ...parsed.budgets, max_requests_per_cycle: 2_001 } }), /budget_invalid/);
  assert.throws(() => parsePilotArgs([]), /--envelope/);
  assert.deepEqual(parsePilotArgs(["--", "--envelope", "approved.json"]), { envelopePath: "approved.json", help: false });
});

test("default-disabled controls and stale source-receipt mirrors cannot activate the remote runner", async () => {
  const database = await createTestDatabase();
  try {
    await assert.rejects(assertPilotActivationControl(database.driver, envelope()), /not_enabled/);
    await persistReviewedSourceReceipts(database.driver, [RECEIPT as unknown as Record<string, unknown>], NOW);
    await assertPilotSourceReceiptsSynced(database.driver, [RECEIPT]);
    await assert.rejects(assertPilotSourceReceiptsSynced(database.driver, [{ ...RECEIPT, reviewed_at: NOW }]), /mismatch/);
  } finally { await database.dispose(); }
});

test("remote preflight binds uncommitted candidate content, Wrangler account, D1 ID, and deployed Worker identity", async () => {
  const rawToml = readFileSync("wrangler.toml", "utf8");
  const configured = configuredD1Target(rawToml);
  assert.deepEqual(configured, { database_name: PILOT_DATABASE_NAME, database_id: DATABASE_ID });
  const calls: string[] = [];
  let workerRequests = 0;
  const validCommands = async (command: string, args: readonly string[]) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${WORKER_SHA}\n`, stderr: "" };
    if (command === "pnpm" && args[0] === "candidate:identity") return { code: 0, stdout: JSON.stringify({
      identity_kind: "gji.candidate.identity.v3", base_git_sha: WORKER_SHA,
      source_content_sha256: SOURCE_CONTENT_SHA256, candidate_bundle_sha256: CANDIDATE_BUNDLE_SHA256,
    }), stderr: "" };
    if (command === "wrangler" && args[0] === "whoami") {
      return { code: 0, stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: ACCOUNT_ID }] }), stderr: "" };
    }
    if (command === "wrangler" && args[0] === "d1") {
      return { code: 0, stdout: JSON.stringify([{ uuid: DATABASE_ID, name: PILOT_DATABASE_NAME }]), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected command" };
  };
  await verifyRemotePilotTarget(envelope(), {
    cwd: process.cwd(),
    wranglerToml: rawToml,
    runCommand: validCommands,
    fetchImpl: async () => {
      workerRequests += 1;
      return new Response(JSON.stringify({ data: {
        deployed_sha: WORKER_SHA,
        deployed_content_sha256: SOURCE_CONTENT_SHA256,
        deployed_bundle_sha256: CANDIDATE_BUNDLE_SHA256,
      } }), { status: 200 });
    },
  });
  assert.equal(workerRequests, 1);
  assert.equal(calls.length, 4);

  let mismatchWorkerRequests = 0;
  await assert.rejects(verifyRemotePilotTarget(envelope(), {
    cwd: process.cwd(),
    wranglerToml: rawToml,
    runCommand: async (command, args) => command === "git" && args[0] === "rev-parse"
      ? { code: 0, stdout: `${WORKER_SHA}\n`, stderr: "" }
      : command === "pnpm" && args[0] === "candidate:identity"
        ? { code: 0, stdout: JSON.stringify({
          identity_kind: "gji.candidate.identity.v3", base_git_sha: WORKER_SHA,
          source_content_sha256: SOURCE_CONTENT_SHA256, candidate_bundle_sha256: CANDIDATE_BUNDLE_SHA256,
        }), stderr: "" }
        : { code: 0, stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: "d".repeat(32) }] }), stderr: "" },
    fetchImpl: async () => {
      mismatchWorkerRequests += 1;
      return new Response("unexpected", { status: 200 });
    },
  }), /account_mismatch/);
  assert.equal(mismatchWorkerRequests, 0, "account mismatch refuses before Worker probing or D1 access");
});

test("the activation-envelope byte hash blocks remote checks unless explicitly supplied", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-pilot-envelope-"));
  try {
    const path = join(directory, "envelope.json");
    const bytes = JSON.stringify(envelope());
    const digest = createHash("sha256").update(bytes).digest("hex");
    await writeFile(path, bytes);
    let externalCalls = 0;
    await assert.rejects(runRemoteDiscoveryPilot(["--envelope", path], {
      cwd: process.cwd(),
      env: {},
      runCommand: async () => { externalCalls += 1; throw new Error("must not probe target"); },
      fetchImpl: async () => { externalCalls += 1; throw new Error("must not fetch worker"); },
      createDriver: () => { externalCalls += 1; throw new Error("must not open D1"); },
      writeOutput: () => undefined,
    }), /not_explicitly_approved/);
    assert.equal(externalCalls, 0);
    assert.match(digest, /^[a-f0-9]{64}$/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function absoluteEnvelope() {
  const base = envelope();
  return parseDiscoveryPilotEnvelope({ ...base, format: "gji.discovery.pilot.v4",
    window: { ...base.window, hard_deadline_at: "2026-09-01T00:16:00Z", cleanup_reserve_seconds: 600 } });
}

test("v4 requires an absolute canonical UTC deadline and an inside-window cleanup reserve; v3 stays strict", () => {
  const fixed = absoluteEnvelope();
  assert.equal(pilotCollectionDeadlineMs(fixed, Date.parse(NOW)), Date.parse("2026-09-01T00:06:00Z"));
  assert.equal(pilotCollectionDeadlineMs(fixed, Date.parse("2026-09-01T00:04:00Z")), Date.parse("2026-09-01T00:06:00Z"));
  assert.equal(pilotCollectionDeadlineMs(envelope(), Date.parse(NOW)), Date.parse(NOW) + 900_000);
  for (const patch of [ { hard_deadline_at: undefined }, { hard_deadline_at: "2026-02-30T00:16:00Z" },
    { hard_deadline_at: "2026-09-01T00:16:00+00:00" }, { cleanup_reserve_seconds: 359 },
    { cleanup_reserve_seconds: 3_601 }, { hard_deadline_at: "2026-09-01T00:05:00Z" } ]) {
    assert.throws(() => parseDiscoveryPilotEnvelope({ ...fixed, window: { ...fixed.window, ...patch } }),
      /activation_absolute_deadline_invalid/);
  }
  assert.throws(() => parseDiscoveryPilotEnvelope({ ...fixed, format: "gji.discovery.pilot.v3" }),
    /activation_envelope_shape_invalid/);
  assert.throws(() => parseDiscoveryPilotEnvelope({ ...envelope(), format: "gji.discovery.pilot.v4" }),
    /activation_envelope_shape_invalid/);
  assert.throws(() => assertPilotCollectionTime(fixed, new Date("2026-09-01T00:05:45Z"), 30_000),
    /activation_absolute_deadline_exhausted/);
});

test("late v4 first launch and direct cadence refuse before any remote or source effect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-absolute-pilot-"));
  try {
    const fixed = absoluteEnvelope();
    const path = join(directory, "synthetic-v4-envelope.json");
    const bytes = JSON.stringify(fixed);
    await writeFile(path, bytes);
    let effects = 0;
    const denied = () => { effects += 1; throw new Error("late launch must have no effect"); };
    await assert.rejects(runRemoteDiscoveryPilot(["--envelope", path], {
      cwd: process.cwd(),
      env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") },
      now: () => new Date("2026-09-01T00:05:45Z"),
      runCommand: async () => denied(), fetchImpl: async () => denied(), createDriver: denied,
      writeOutput: () => undefined,
    }), /activation_absolute_deadline_exhausted/);
    await assert.rejects(runCadencedDiscoveryPilot({
      envelope: fixed, activationSha256: "f".repeat(64),
      driver: { query: async () => denied(), run: async () => denied(), batch: async () => denied() },
      now: () => new Date("2026-09-01T00:06:00Z"),
    }), /activation_absolute_deadline_exhausted/);
    assert.equal(effects, 0, "no target probe, D1 open/query, or source request can occur on late launch");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("v4 supervisor enforces absolute collection cutoff then independently stops and reads back within reserve", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-supervised-pilot-"));
  try {
    const bytes = JSON.stringify(absoluteEnvelope());
    const path = join(directory, "synthetic-v4-envelope.json");
    await writeFile(path, bytes);
    let at = Date.parse(NOW);
    const commands: string[][] = [];
    const signals: Array<{ signal: string; at: number }> = [];
    const receipts: Record<string, unknown>[] = [];
    let launches = 0;
    const result = await runSupervisedLivePilot(path, {
      env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") },
      now: () => at, sleep: async (ms) => { at += ms; }, write: (r) => receipts.push(r),
      launch: (argv): OwnedPilotProcess => {
        commands.push([...argv]);
        launches += 1;
        if (launches === 2) return { done: Promise.resolve({ code: 0, signal: null }), signal: () => undefined /* post-exit owned-group drain */ };
        let end: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { end = resolve; });
        return { done, signal: (signal) => {
          signals.push({ signal, at });
          // TERM-ignoring owned collector is forcibly bounded, not called clean exit0.
          if (signal === "SIGKILL") end!({ code: null, signal });
        } };
      },
    });
    assert.equal(result, 1, "forced collector shutdown stays failure even when independent stop verifies");
    assert.deepEqual(signals.map((r) => r.signal), ["SIGTERM", "SIGKILL"]);
    assert.equal(signals[0]?.at, Date.parse("2026-09-01T00:06:00Z"));
    assert.equal(commands.length, 2);
    assert.ok(commands[0]?.includes("src/discovery/pilot-cli.ts"));
    assert.ok(commands[1]?.includes("src/discovery/pilot-stop-cli.ts"));
    const stopStart = receipts.find((r) => r.phase === "independent_stop_start");
    assert.ok(stopStart);
    assert.ok(Date.parse(String(stopStart.at)) >= Date.parse("2026-09-01T00:06:32Z"), "allow bounded detached commands to settle first");
    assert.ok(at < Date.parse("2026-09-01T00:16:00Z"));
    assert.equal(receipts.at(-1)?.phase, "independent_stop_exit");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("v4 supervisor actually terminates its TERM-ignoring owned process before independent shutdown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-native-supervisor-"));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const bytes = JSON.stringify(absoluteEnvelope());
    const path = join(directory, "synthetic-v4-envelope.json");
    await writeFile(path, bytes);
    let at = Date.parse(NOW);
    let ready = Promise.resolve();
    let collectorClosed = false;
    let launches = 0;
    let actualExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const result = await runSupervisedLivePilot(path, {
      env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") },
      now: () => at,
      sleep: async (ms) => { await ready; await new Promise((resolve) => setTimeout(resolve, 3)); at += ms; },
      write: (receipt) => console.log(`native-supervisor-fixture ${JSON.stringify(receipt)}`),
      launch: (argv) => {
        launches += 1;
        if (launches === 2) {
          assert.ok(argv.includes("src/discovery/pilot-stop-cli.ts"));
          assert.equal(collectorClosed, true, "independent stop follows real owned process exit, not a fictional signal receipt");
          assert.throws(() => process.kill(child!.pid!, 0), { code: "ESRCH" });
          return { done: Promise.resolve({ code: 0, signal: null }), signal: () => undefined /* post-exit owned-group drain */ };
        }
        child = spawn(process.execPath, ["--eval", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"],
          { detached: true, stdio: ["ignore", "pipe", "pipe"] });
        console.log(`native-supervisor-fixture owned_pid=${child.pid}`);
        ready = new Promise<void>((resolve, reject) => {
          child!.stdout!.once("data", () => resolve());
          child!.once("error", reject);
        });
        const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
          child!.once("error", reject);
          child!.once("close", (code, signal) => { collectorClosed = true; actualExit = { code, signal }; resolve(actualExit); });
        });
        return { done, signal: (signal) => process.kill(-child!.pid!, signal) };
      },
    });
    assert.equal(result, 1);
    assert.deepEqual(actualExit, { code: null, signal: "SIGKILL" }, "explicit forced termination is never reported as native exit0");
    assert.equal(launches, 2);
    assert.equal(collectorClosed, true);
  } finally {
    if (child?.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* verified fixture already exited */ } }
    await rm(directory, { recursive: true, force: true });
  }
});

test("v4 collector watchdog exits a real lingering process without a surviving supervisor", async () => {
  const script = `import('./src/discovery/pilot-deadline.ts').then(({armPilotCollectionWatchdog}) => {
    armPilotCollectionWatchdog({format:'gji.discovery.pilot.v4',window:{duration_seconds:900,
      hard_deadline_at:new Date(Date.now()+600000+150).toISOString(),cleanup_reserve_seconds:600}});
    setInterval(()=>{},1000);
  });`;
  const child = spawn(process.execPath, ["--import", "tsx", "--eval", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (part) => { stderr += String(part); });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  console.log(`native-collector-watchdog-fixture ${JSON.stringify({ pid: child.pid, argv: [process.execPath, "--import", "tsx", "--eval", script], ...exit, stderr })}`);
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.match(stderr, /activation_absolute_collection_watchdog_expired/);
  assert.throws(() => process.kill(child.pid!, 0), { code: "ESRCH" });
});

test("v4 collector and stop watchdogs kill their real owned groups including in-flight descendants", async () => {
  for (const [watchdog, offset] of [["armPilotCollectionWatchdog", 600_000], ["armPilotStopWatchdog", 6_000]] as const) {
  const script = `Promise.all([import('./src/discovery/pilot-deadline.ts'),import('node:child_process')]).then(([deadline,{spawn}]) => {
    deadline.${watchdog}({format:'gji.discovery.pilot.v4',window:{duration_seconds:900,
      hard_deadline_at:new Date(Date.now()+${offset}+300).toISOString(),cleanup_reserve_seconds:600}},true);
    const child=spawn(process.execPath,['--eval','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(JSON.stringify({descendant:child.pid})); setInterval(()=>{},1000);
  });`;
  const child = spawn(process.execPath, ["--import", "tsx", "--eval", script],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (part) => { stdout += String(part); });
  child.stderr.on("data", (part) => { stderr += String(part); });
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    assert.deepEqual(exit, { code: null, signal: "SIGKILL" });
    const descendant = Number(JSON.parse(stdout.trim()).descendant);
    assert.ok(Number.isSafeInteger(descendant) && descendant > 0);
    let state: string | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try { state = readFileSync(`/proc/${descendant}/stat`, "utf8").split(") ")[1]?.[0]; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; state = undefined; }
      if (!state || state === "Z") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    console.log(`native-watchdog-group-fixture ${JSON.stringify({ watchdog, pid: child.pid, descendant, descendant_state: state ?? "absent", ...exit, stderr })}`);
    assert.ok(!state || state === "Z", "owned descendant is exited, not continuing work; zombie is disclosed, not called absent");
    assert.match(stderr, watchdog === "armPilotCollectionWatchdog"
      ? /activation_absolute_collection_watchdog_expired/ : /activation_absolute_stop_watchdog_expired/);
  } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* owned group already exited */ } }
  }
});

test("v4 correction rejects every reserve below 405 seconds and preserves worst-case forced stop headroom at its floor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-reserve-floor-"));
  try {
    const path = join(directory, "synthetic-envelope.json");
    for (const reserve of [391, 392, 394, 404, 405]) {
      const fixed = absoluteEnvelope();
      const candidate = { ...fixed, window: { ...fixed.window, cleanup_reserve_seconds: reserve } };
      const bytes = JSON.stringify(candidate);
      await writeFile(path, bytes);
      let at = Date.parse(NOW);
      let launches = 0;
      let killAt: number | undefined;
      let end: ((value: { code: number | null; signal: NodeJS.Signals | null }) => void) | undefined;
      let stopStartedAt: number | undefined;
      const execute = () => runSupervisedLivePilot(path, {
        env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") },
        now: () => at,
        sleep: async (ms) => {
          at += ms;
          // Consume almost the full five-second kill-observation allowance.
          if (killAt !== undefined && at >= killAt + 4_900) end?.({ code: null, signal: "SIGKILL" });
        },
        write: () => undefined,
        launch: (argv, childEnv) => {
          launches += 1;
          if (launches === 2) {
            assert.ok(argv.includes("src/discovery/pilot-stop-cli.ts"));
            assert.equal(childEnv.GJI_LIVE_PILOT_PROCESS_GROUP, "owned", "stop child also owns and retains its D1 group");
            stopStartedAt = at;
            return { done: Promise.resolve({ code: 0, signal: null }), signal: () => undefined };
          }
          const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { end = resolve; });
          return { done, signal: (signal) => { if (signal === "SIGKILL") killAt = at; } };
        },
      });
      if (reserve < 405) {
        await assert.rejects(execute(), /activation_supervised_cleanup_reserve_unavailable/);
        assert.equal(launches, 0, `${reserve}s must fail before any process`);
      } else {
        assert.equal(await execute(), 1, "forced collector stays failure even after independent cleanup");
        assert.equal(launches, 2);
        assert.ok(stopStartedAt !== undefined);
        assert.ok(stopStartedAt! + 360_000 < Date.parse(fixed.window.hard_deadline_at!) - 6_000,
          "full stop runtime ends strictly before hard-minus-six-seconds even at worst collector termination timing");
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("v4 independent stop-only wrapper launches no collector and owns the stop group after collection cutoff", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-stop-only-"));
  try {
    const path = join(directory, "synthetic-v4-envelope.json");
    const fixed = absoluteEnvelope();
    const bytes = JSON.stringify(fixed);
    await writeFile(path, bytes);
    const env = { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") };
    let at = Date.parse("2026-09-01T00:08:00Z");
    let launches = 0;
    let drained = false;
    const receipts: Record<string, unknown>[] = [];
    assert.equal(await runSupervisedLivePilot(path, {
      env, stopOnly: true, now: () => at, sleep: async (ms) => { at += ms; }, write: (r) => receipts.push(r),
      launch: (argv, childEnv) => {
        launches += 1;
        assert.ok(argv.includes("src/discovery/pilot-stop-cli.ts"));
        assert.equal(argv.includes("src/discovery/pilot-cli.ts"), false);
        assert.equal(childEnv.GJI_LIVE_PILOT_PROCESS_GROUP, "owned");
        return { done: Promise.resolve({ code: 0, signal: null }), signal: (signal) => { assert.equal(signal, "SIGKILL"); drained = true; } };
      },
    }), 0);
    assert.equal(launches, 1);
    assert.equal(drained, true, "stop's known owned group is drained even after native exit0");
    assert.deepEqual(receipts.map((r) => r.phase), ["independent_stop_start", "independent_stop_exit"]);
    at = Date.parse(fixed.window.hard_deadline_at!) - 366_000;
    await assert.rejects(runSupervisedLivePilot(path, {
      env, stopOnly: true, now: () => at, write: () => undefined,
      launch: () => { launches += 1; throw new Error("late operator must not launch"); },
    }), /activation_independent_stop_time_unavailable/);
    assert.equal(launches, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("v4 supervisor refuses v3, insufficient cleanup time, and late launch without opening a process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-supervisor-refusal-"));
  try {
    const path = join(directory, "synthetic-envelope.json");
    let effects = 0;
    for (const [candidate, at, error] of [
      [envelope(), NOW, /activation_absolute_envelope_required/],
      [{ ...absoluteEnvelope(), window: { ...absoluteEnvelope().window, cleanup_reserve_seconds: 360 } }, NOW,
        /activation_supervised_cleanup_reserve_unavailable/],
      [absoluteEnvelope(), "2026-09-01T00:05:45Z", /activation_absolute_deadline_exhausted/],
    ] as const) {
      const bytes = JSON.stringify(candidate);
      await writeFile(path, bytes);
      await assert.rejects(runSupervisedLivePilot(path, {
        env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") },
        now: () => Date.parse(at), launch: () => { effects += 1; throw new Error("must not launch"); }, write: () => undefined,
      }), error);
    }
    assert.equal(effects, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("v4 resume clamps an extended persisted checkpoint to its original absolute collection cutoff", async () => {
  const database = await activatedFixtureDatabase();
  try {
    const fixed = absoluteEnvelope();
    const activationSha256 = "7".repeat(64);
    const first = await runCadencedDiscoveryPilot({
      driver: database.driver, envelope: fixed, activationSha256,
      sourceReceipts: SOURCE_RECEIPTS, manifestEntries: [], fixtures: true,
      now: () => new Date(NOW), sleep: async () => { throw new Error("simulated_worker_restart"); },
    });
    assert.equal(first.state, "failed");
    assert.equal(first.cycles.length, 1);
    assert.equal(first.deadline_at, "2026-09-01T00:06:00.000Z");
    await database.driver.run("UPDATE discovery_pilot_lock SET deadline_at=? WHERE id=1",
      ["2026-09-01T00:20:00.000Z"]);
    let at = Date.parse("2026-09-01T00:02:00Z");
    const resumed = await runCadencedDiscoveryPilot({
      driver: database.driver, envelope: fixed, activationSha256,
      sourceReceipts: SOURCE_RECEIPTS, manifestEntries: [], fixtures: true,
      now: () => new Date(at), sleep: async (ms) => { at += ms; },
    });
    assert.equal(resumed.state, "expired", resumed.error ?? undefined);
    assert.equal(resumed.cycles.length, 1, "only the 00:05 ordinal runs; 00:10 is outside the absolute cutoff");
    assert.equal(resumed.deadline_at, "2026-09-01T00:06:00.000Z");
    const [lock] = await database.driver.query<{ deadline_at: string }>("SELECT deadline_at FROM discovery_pilot_lock WHERE id=1");
    assert.equal(lock?.deadline_at, resumed.deadline_at, "DB checkpoint agrees with the clamped serving/window deadline");
    assert.equal(at, Date.parse(resumed.deadline_at));
  } finally { await database.dispose(); }
});

test("cadenced runner generates cycle keys and advances the clock automatically within the approved finite window", async () => {
  const database = await activatedFixtureDatabase();
  try {
    let clockMs = Date.parse(NOW);
    const sleeps: number[] = [];
    const result = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: envelope(),
      activationSha256: "e".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      now: () => new Date(clockMs),
      sleep: async (milliseconds) => { sleeps.push(milliseconds); clockMs += milliseconds; },
    });
    assert.equal(result.state, "completed", result.error ?? undefined);
    assert.equal(result.cycles.length, 3);
    assert.equal(result.cycles.every((cycle) => cycle.state === "partial"), true,
      "empty fixture boards report partial ingest rather than fake refresh success");
    assert.equal(result.cycles[0]?.cycle_key, `pilot.${"e".repeat(12)}.0001`);
    assert.equal(result.cycles[1]?.cycle_key, `pilot.${"e".repeat(12)}.0002`);
    assert.equal(result.cycles[2]?.cycle_key, `pilot.${"e".repeat(12)}.0003`);
    assert.equal(sleeps.reduce((sum, item) => sum + item, 0), 600_000);
    const rows = await database.driver.query<{ cycle_key: string; started_at: string; state: string }>(
      "SELECT cycle_key, started_at, state FROM discovery_cycles WHERE cycle_key LIKE ? ORDER BY cycle_key",
      [`pilot.${"e".repeat(12)}.%`],
    );
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row) => row.started_at), [
      NOW,
      "2026-09-01T00:05:00.000Z",
      "2026-09-01T00:10:00.000Z",
    ]);
    assert.equal(rows.every((row) => row.state === "partial"), true);
    const [checkpoint] = await database.driver.query<{ next_ordinal: number }>(
      "SELECT next_ordinal FROM discovery_pilot_lock WHERE id=1",
    );
    assert.equal(checkpoint?.next_ordinal, 4);
  } finally { await database.dispose(); }
});

test("cumulative pilot reservations survive process restart and completed windows cannot replay spend", async () => {
  const database = await activatedFixtureDatabase();
  try {
    let firstClock = Date.parse(NOW);
    const first = await runCadencedDiscoveryPilot({
      driver: database.driver, envelope: envelope(), activationSha256: "9".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS, manifestEntries: [], manifestPath: "manifest/boards.json", fixtures: true,
      now: () => new Date(firstClock),
      sleep: async () => { throw new Error("simulated_worker_restart"); },
    });
    assert.equal(first.state, "failed");
    assert.equal(first.cycles.length, 1);
    assert.equal(first.reserved_requests, 0, "completed ordinal usage is durably settled before advancing");
    const [checkpoint] = await database.driver.query<{ next_ordinal: number }>(
      "SELECT next_ordinal FROM discovery_pilot_lock WHERE id=1",
    );
    assert.equal(checkpoint?.next_ordinal, 2);

    let resumedClock = Date.parse(NOW);
    const resumed = await runCadencedDiscoveryPilot({
      driver: database.driver, envelope: envelope(), activationSha256: "9".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS, manifestEntries: [], manifestPath: "manifest/boards.json", fixtures: true,
      now: () => new Date(resumedClock),
      sleep: async (milliseconds) => { resumedClock += milliseconds; },
    });
    assert.equal(resumed.state, "completed", resumed.error ?? undefined);
    assert.equal(resumed.cycles.length, 2, "resume runs only the two uncheckpointed ordinals");
    const replay = await runCadencedDiscoveryPilot({
      driver: database.driver, envelope: envelope(), activationSha256: "9".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS, manifestEntries: [], manifestPath: "manifest/boards.json", fixtures: true,
      now: () => new Date(resumedClock), sleep: async () => undefined,
    });
    assert.equal(replay.state, "completed");
    assert.equal(replay.cycles.length, 0);
    assert.equal(replay.total_requests, resumed.total_requests);
    assert.equal(replay.total_bytes, resumed.total_bytes);
    assert.equal(replay.total_runtime_ms, resumed.total_runtime_ms);
  } finally { await database.dispose(); }
});

test("remote D1 logical call and SQL-byte reservations fail closed before exceeding the activation caps", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const base = envelope();
    const bounded = envelope({ budgets: { ...base.budgets,
      max_remote_db_calls: 60,
      max_remote_db_command_bytes: 64_500,
      max_remote_db_result_bytes: 131_072,
    } });
    const activationSha256 = "8".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    const metered = await testMeter(t, database.driver, activationSha256, bounded);
    await assert.rejects(metered.query("SELECT 1 AS value"),
      /activation_remote_db_command_budget_exhausted/);
    const [budget] = await database.driver.query<{ used_remote_db_calls: number; used_remote_db_command_bytes: number }>(
      "SELECT used_remote_db_calls, used_remote_db_command_bytes FROM discovery_pilot_budget WHERE id=1",
    );
    assert.equal(budget?.used_remote_db_calls, 48, "ordinary admission cannot consume the already booked emergency escrow");
    assert.equal(Number(budget?.used_remote_db_command_bytes), 64_000);
  } finally { await database.dispose(); }
});

test("timed-out Wrangler child is signaled and awaited as an owned process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-wrangler-timeout-"));
  try {
    await writeFile(join(directory, "d1"), "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000);\n");
    const driver = new WranglerRemoteDriver({ binary: process.execPath, cwd: directory,
      mode: "remote", commandTimeoutMs: 50 });
    const started = performance.now();
    await assert.rejects(driver.query("SELECT 1 AS value"),
      /Wrangler child was terminated after 50ms \(signal=SIG(?:TERM|KILL)/);
    assert.ok(performance.now() - started < 3_000, "the owned process is killed and awaited within the reserve window");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("ordinary D1 work cannot consume the capacity needed to release its owned pilot lease", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const base = envelope();
    const bounded = envelope({ budgets: { ...base.budgets,
      max_remote_db_calls: 60,
      max_remote_db_command_bytes: 256_000,
      max_remote_db_result_bytes: 131_072,
    } });
    const activationSha256 = "8".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    await database.driver.run(
      "UPDATE discovery_pilot_lock SET activation_sha256=?, owner='owned-pilot', lease_until=? WHERE id=1",
      [activationSha256, new Date(Date.parse(NOW) + 60_000).toISOString()],
    );
    const metered = await testMeter(t, database.driver, activationSha256, bounded);
    for (let call = 0; call < 4; call += 1) {
      await metered.query("SELECT 1 AS value");
    }
    const [beforeCleanup] = await database.driver.query<{ used_remote_db_calls: number }>(
      "SELECT used_remote_db_calls FROM discovery_pilot_budget WHERE id=1",
    );
    assert.equal(Number(beforeCleanup?.used_remote_db_calls), 48 + 12);
    let deniedAdmissionWrites = 0;
    const tracked: D1Driver = {
      run: (sql, params) => { deniedAdmissionWrites += 1; return database.driver.run(sql, params); },
      query: (sql, params) => database.driver.query(sql, params),
      batch: (statements) => database.driver.batch(statements),
    };
    const restarted = await testMeter(t, tracked, activationSha256, bounded);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(restarted.query("SELECT 1 AS value"), /activation_remote_db_command_budget_exhausted/);
    }
    assert.equal(deniedAdmissionWrites, 0, "shared issuance must refuse exhausted ordinary work before an unpriced enforcing UPDATE");

    const cleanup = metered.emergencyDriver();
    await cleanup.run(
      "UPDATE discovery_pilot_lock SET owner=NULL, lease_until=NULL WHERE id=1 AND activation_sha256=? AND owner=?",
      [activationSha256, "owned-pilot"],
    );
    const [verified] = await cleanup.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_pilot_lock WHERE id=1",
    );
    assert.equal(verified?.owner, null);
    assert.equal(metered.emergencyUsageSnapshot().calls, 4);
    const [lock] = await database.driver.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_pilot_lock WHERE id=1",
    );
    assert.equal(lock?.owner, null, "finally must retain capacity to release the exact owned pilot lease");
  } finally { await database.dispose(); }
});

test("remote D1 result-byte metering persists its fail-closed ceiling across process restart", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const base = envelope();
    const bounded = envelope({ budgets: { ...base.budgets,
      max_remote_db_calls: 60,
      max_remote_db_command_bytes: 1_000_000,
      max_remote_db_result_bytes: 131_072,
    } });
    const activationSha256 = "6".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    const firstProcess = await testMeter(t, database.driver, activationSha256, bounded);
    await assert.rejects(firstProcess.query("SELECT ? AS value", ["x".repeat(150_000)]),
      /activation_remote_db_result_budget_exhausted/);
    const [afterFirst] = await database.driver.query<{ used_remote_db_calls: number; used_remote_db_result_bytes: number }>(
      "SELECT used_remote_db_calls, used_remote_db_result_bytes FROM discovery_pilot_budget WHERE id=1",
    );
    assert.equal(Number(afterFirst?.used_remote_db_calls), 48 + 3);
    assert.equal(Number(afterFirst?.used_remote_db_result_bytes), 131_072,
      "ordinary result ceiling includes the already booked 64KB emergency escrow");

    const restartedProcess = await testMeter(t, database.driver, activationSha256, bounded,
      Number(afterFirst?.used_remote_db_result_bytes));
    await assert.rejects(restartedProcess.query("SELECT 1 AS value"),
      /activation_remote_db_command_budget_exhausted/);
    const [afterRestart] = await database.driver.query<{ used_remote_db_result_bytes: number }>(
      "SELECT used_remote_db_result_bytes FROM discovery_pilot_budget WHERE id=1",
    );
    assert.equal(Number(afterRestart?.used_remote_db_result_bytes), 131_072);
  } finally { await database.dispose(); }
});

test("emergency window close is activation- and owner-bound; foreign leases remain untouched", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const inputEnvelope = envelope();
    const activationSha256 = "5".repeat(64);
    const deadlineAt = new Date(Date.parse(NOW) + 60_000).toISOString();
    await initializePilotBudget(database.driver, inputEnvelope, activationSha256, NOW);
    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256, true, deadlineAt, NOW);
    await database.driver.run(
      "UPDATE discovery_pilot_lock SET activation_sha256=?,owner='unowned-pilot',lease_until=? WHERE id=1",
      [activationSha256, deadlineAt],
    );
    await database.driver.run(
      "UPDATE discovery_scheduler_lock SET cycle_key='unowned-cycle',owner='unowned-scheduler',lease_until=? WHERE id=1",
      [deadlineAt],
    );
    const metered = await testMeter(t, database.driver, activationSha256, inputEnvelope);
    const wrongEnvelope = { ...inputEnvelope, target: { ...inputEnvelope.target, policy_sha256: "f".repeat(64) } };
    await assert.rejects(finalizePilotWindow({ driver: metered, envelope: wrongEnvelope,
      activationSha256, at: NOW, stop: true }), /activation_emergency_stop_binding_mismatch/);
    const [stillActive] = await database.driver.query<{ window_active: number; automation_enabled: number }>(
      `SELECT budget.window_active,control.automation_enabled FROM discovery_pilot_budget AS budget
       CROSS JOIN discovery_control AS control WHERE budget.id=1 AND control.id=1`,
    );
    assert.equal(stillActive?.window_active, 1, "a policy mismatch cannot close a different window");
    await assert.rejects(finalizePilotWindow({ driver: metered, envelope: inputEnvelope,
      activationSha256, at: NOW, stop: true }), /activation_emergency_stop_owner_binding_mismatch/);
    const [stillOwned] = await database.driver.query<{ window_active: number; automation_enabled: number }>(
      `SELECT budget.window_active,control.automation_enabled FROM discovery_pilot_budget AS budget
       CROSS JOIN discovery_control AS control WHERE budget.id=1 AND control.id=1`,
    );
    assert.equal(stillOwned?.window_active, 1, "an unknown active owner prevents global control changes");
    const [pilotOwner] = await database.driver.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_pilot_lock WHERE id=1");
    const [schedulerOwner] = await database.driver.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_scheduler_lock WHERE id=1");
    assert.equal(pilotOwner?.owner, "unowned-pilot");
    assert.equal(schedulerOwner?.owner, "unowned-scheduler");
    await database.driver.run("UPDATE discovery_pilot_lock SET owner=NULL,lease_until=NULL WHERE id=1");
    await database.driver.run("UPDATE discovery_scheduler_lock SET cycle_key=NULL,owner=NULL,lease_until=NULL WHERE id=1");
    await database.driver.run(
      "UPDATE discovery_pilot_lock SET activation_sha256=?,owner='owned-pilot',lease_until=?,deadline_at=? WHERE id=1",
      [activationSha256, deadlineAt, deadlineAt],
    );

    await finalizePilotWindow({ driver: metered, envelope: inputEnvelope, activationSha256, at: NOW,
      stop: false, expectedPilotOwner: "owned-pilot" });
    const [closed] = await database.driver.query<{ window_active: number; automation_enabled: number;
      admission_enabled: number; stopped: number }>(
      `SELECT budget.window_active,control.automation_enabled,control.admission_enabled,control.stopped
       FROM discovery_pilot_budget AS budget CROSS JOIN discovery_control AS control
       WHERE budget.id=1 AND control.id=1`,
    );
    assert.deepEqual(closed, { window_active: 0, automation_enabled: 0, admission_enabled: 0, stopped: 0 });
    const [pilotLock] = await database.driver.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_pilot_lock WHERE id=1");
    const [schedulerLock] = await database.driver.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_scheduler_lock WHERE id=1");
    assert.equal(pilotLock?.owner, null, "the exact owned pilot lease was released");
    assert.equal(schedulerLock?.owner, null, "no foreign scheduler lease was touched");

    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256, true, deadlineAt, NOW);
    await database.driver.run("UPDATE discovery_control SET automation_enabled=1,admission_enabled=1 WHERE id=1");
    await finalizePilotWindow({ driver: metered, envelope: inputEnvelope, activationSha256, at: NOW, stop: true });
    const [stopped] = await database.driver.query<{ window_active: number; automation_enabled: number;
      admission_enabled: number; stopped: number }>(
      `SELECT budget.window_active,control.automation_enabled,control.admission_enabled,control.stopped
       FROM discovery_pilot_budget AS budget CROSS JOIN discovery_control AS control
       WHERE budget.id=1 AND control.id=1`,
    );
    assert.deepEqual(stopped, { window_active: 0, automation_enabled: 0, admission_enabled: 0, stopped: 1 });
    const emergencyUsage = metered.emergencyUsageSnapshot();
    assert.equal(emergencyUsage.statements, 11);
    assert.equal(emergencyUsage.calls, 20);
    assert.ok(emergencyUsage.commandBytes > 0 && emergencyUsage.commandBytes <= 64_000);
    assert.equal(emergencyUsage.resultBytes, 44_000);
    assert.equal(emergencyUsage.runtimeMs, 180_000);
  } finally { await database.dispose(); }
});

test("finalization cannot disable a replacement activation with the same policy after the old window expires", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const bounded = envelope();
    const activationSha256 = "2".repeat(64);
    const replacementSha256 = "1".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    const deadline = new Date(Date.parse(NOW) + 60_000).toISOString();
    const replacementAt = new Date(Date.parse(NOW) + 120_000).toISOString();
    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256, true, deadline, NOW);
    const racing: D1Driver = {
      query: (sql, params) => database.driver.query(sql, params),
      run: (sql, params) => database.driver.run(sql, params),
      batch: async (statements) => {
        // A real authorized replacement is admitted only after expiry and with no live lease.
        await initializePilotBudget(database.driver, bounded, replacementSha256, replacementAt);
        await setPilotWindowActive(database.driver, replacementSha256, replacementSha256, POLICY_SHA256, true,
          new Date(Date.parse(replacementAt) + 300_000).toISOString(), replacementAt);
        return database.driver.batch(statements);
      },
    };
    const metered = await testMeter(t, racing, activationSha256, bounded);
    await assert.rejects(finalizePilotWindow({ driver: metered, envelope: bounded, activationSha256,
      at: replacementAt, stop: true }), /activation_emergency_stop_write_failed/);
    const [current] = await database.driver.query<{ activation_sha256: string; window_active: number;
      automation_enabled: number; admission_enabled: number; stopped: number }>(`SELECT
      budget.activation_sha256,budget.window_active,control.automation_enabled,control.admission_enabled,control.stopped
      FROM discovery_pilot_budget AS budget CROSS JOIN discovery_control AS control WHERE budget.id=1 AND control.id=1`);
    assert.deepEqual(current, { activation_sha256: replacementSha256, window_active: 1,
      automation_enabled: 1, admission_enabled: 1, stopped: 0 }, "a same-policy replacement activation remains untouched");
  } finally { await database.dispose(); }
});

test("emergency reserve survives a new driver and competing instances cannot mint another 16 statements", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const bounded = envelope();
    const activationSha256 = "4".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    const first = await testMeter(t, database.driver, activationSha256, bounded);
    for (let index = 0; index < 8; index += 1) await first.emergencyDriver().query("SELECT 1 AS value");
    const restarted = await testMeter(t, database.driver, activationSha256, bounded);
    for (let index = 0; index < 8; index += 1) await restarted.emergencyDriver().query("SELECT 1 AS value");
    const competitors = await Promise.all(Array.from({ length: 3 }, () => testMeter(t, database.driver, activationSha256, bounded)));
    const outcomes = await Promise.allSettled(competitors.map((meter) => meter.emergencyDriver().query("SELECT 1 AS value")));
    assert.ok(outcomes.every((outcome) => outcome.status === "rejected" &&
      /activation_remote_db_emergency_reserve_exhausted/.test(String(outcome.reason))),
    "restart and independent instances must not reset the shared statement sub-cap");
  } finally { await database.dispose(); }
});

test("ordinary D1 admission refusals themselves are durably prepaid and bounded across new instances", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const base = envelope();
    const bounded = envelope({ budgets: { ...base.budgets, max_remote_db_calls: 60 } });
    const activationSha256 = "0".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    // Fault injection: D1's own guard is already full, before local issuance has run.
    await database.driver.run("UPDATE discovery_pilot_budget SET used_remote_db_calls=60 WHERE id=1");
    let writes = 0;
    const tracked: D1Driver = { ...database.driver,
      run: (sql, params) => { writes += 1; return database.driver.run(sql, params); },
      query: (sql, params) => database.driver.query(sql, params),
      batch: (statements) => database.driver.batch(statements),
    };
    let last: MeteredPilotD1Driver | undefined;
    for (let index = 0; index < 8; index += 1) {
      last = await testMeter(t, tracked, activationSha256, bounded);
      await assert.rejects(last.query("SELECT 1 AS value"), /activation_remote_db_command_budget_exhausted/);
    }
    assert.equal(writes, 4, "four refused enforcing UPDATEs consume the entire twelve-call ordinary allowance conservatively; later attempts issue none");
    assert.equal(last?.sharedAccountingSnapshot()?.calls, 60, "the same-host aggregate includes all refused enforcing writes and emergency escrow");
    assert.equal(last?.sharedAccountingSnapshot()?.resultBytes, 64_000 + 4 * 256);
  } finally { await database.dispose(); }
});

test("ordinary result accounting stays owned across D1 await while an independent stop remains available", async (t) => {
  const database = await activatedFixtureDatabase();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let owned: Promise<unknown> | undefined;
  try {
    const bounded = envelope();
    const bytes = Buffer.from(JSON.stringify(bounded));
    const activationSha256 = createHash("sha256").update(bytes).digest("hex");
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256, true,
      new Date(Date.parse(NOW) + 300_000).toISOString(), NOW);
    const held: D1Driver = {
      run: (sql, params) => database.driver.run(sql, params),
      query: async <T>(sql: string, params?: readonly unknown[]) => {
        if (sql === "SELECT 7 AS value") { entered(); await gate; }
        return database.driver.query<T>(sql, params);
      },
      batch: (statements) => database.driver.batch(statements),
    };
    const first = await testMeter(t, held, activationSha256, bounded);
    owned = first.query("SELECT 7 AS value");
    await started;
    let enforcingWrites = 0;
    const competing = await testMeter(t, { ...held, run: (sql, params) => {
      enforcingWrites += 1; return database.driver.run(sql, params);
    } }, activationSha256, bounded);
    await assert.rejects(competing.query("SELECT 8 AS value"), /activation_ordinary_journal_busy_or_interrupted/);
    assert.equal(enforcingWrites, 0, "another instance cannot issue unaccounted SQL while an ordinary result is outstanding");
    const root = emergencyRoots.get(t)!;
    const path = join(root, "approved-envelope.json");
    await writeFile(path, bytes);
    assert.equal(await runIndependentPilotStop(["--envelope", path], { createDriver: () => database.driver,
      emergencyJournalRoot: root, env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: activationSha256 },
      now: () => new Date(NOW), writeOutput: () => undefined }), 0);
    release();
    assert.deepEqual(await owned, [{ value: 7 }]);
    assert.equal(first.sharedAccountingSnapshot()?.calls, 48 + 3);
    assert.deepEqual(await competing.query("SELECT 8 AS value"), [{ value: 8 }], "result accounting finished and only then released ordinary ownership");
  } finally {
    release();
    try { await owned; } finally { await database.dispose(); }
  }
});

test("rejected emergency enforcing writes burn durable tickets and cannot loop past the prepaid escrow", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const bounded = envelope();
    const activationSha256 = "3".repeat(64);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    // A mismatched durable counter is a refusal, never a reason to mint new capacity.
    await database.driver.run("UPDATE discovery_pilot_budget SET emergency_used_statements=16 WHERE id=1");
    let enforcingWrites = 0;
    let targetReads = 0;
    const tracked: D1Driver = {
      run: (sql, params) => { enforcingWrites += 1; return database.driver.run(sql, params); },
      query: <T>(sql: string, params?: readonly unknown[]) => { targetReads += 1; return database.driver.query<T>(sql, params); },
      batch: (statements) => database.driver.batch(statements),
    };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const restarted = await testMeter(t, tracked, activationSha256, bounded);
      await assert.rejects(restarted.emergencyDriver().query("SELECT 1 AS value"), /activation_remote_db_emergency_reserve_exhausted/);
    }
    assert.equal(enforcingWrites, 16, "a refused ledger UPDATE itself burns one durable ticket; later attempts issue zero D1 calls");
    assert.equal(targetReads, 0);
    const [budget] = await database.driver.query<{ used_remote_db_calls: number; used_remote_db_command_bytes: number;
      used_remote_db_result_bytes: number }>("SELECT used_remote_db_calls,used_remote_db_command_bytes,used_remote_db_result_bytes FROM discovery_pilot_budget WHERE id=1");
    assert.deepEqual(budget, { used_remote_db_calls: 48, used_remote_db_command_bytes: 64_000, used_remote_db_result_bytes: 64_000 },
      "the aggregate prepaid escrow accounts for even denied enforcing calls; it is not added on top of the caps");
  } finally { await database.dispose(); }
});

test("an independent stop with a missing issuance journal fails before any D1 open or enrollment fallback", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gji-missing-stop-journal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bounded = envelope();
  const bytes = Buffer.from(JSON.stringify(bounded));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const path = join(directory, "envelope.json");
  await writeFile(path, bytes);
  let opens = 0;
  await assert.rejects(runIndependentPilotStop(["--envelope", path], {
    env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: hash }, emergencyJournalRoot: join(directory, "missing"),
    createDriver: () => { opens += 1; throw new Error("must not open D1"); },
  }), /activation_emergency_journal_unavailable/);
  assert.equal(opens, 0);
});

test("supported independent stop survives a real process restart, shares its issued cap with competitors, and never steals leases", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gji-independent-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const lifecyclePath = join(directory, "lifecycle.jsonl");
  const event = (stage: string) => {
    const value = { at: new Date().toISOString(), pid: process.pid, stage };
    appendFileSync(lifecyclePath, `${JSON.stringify(value)}\n`);
    process.stderr.write(`independent-stop-lifecycle ${JSON.stringify(value)}\n`);
  };
  event("parent-start");
  const persistTo = join(directory, "d1");
  const journalRoot = join(directory, "issuance");
  const base = envelope();
  const bounded = envelope({ budgets: { ...base.budgets, max_remote_db_calls: 1_000,
    max_remote_db_command_bytes: 8_000_000, max_remote_db_result_bytes: 8_000_000 } });
  const bytes = Buffer.from(JSON.stringify(bounded));
  const activationSha256 = createHash("sha256").update(bytes).digest("hex");
  const envelopePath = join(directory, "envelope.json");
  await writeFile(envelopePath, bytes);
  const database = await createTestDatabase({ persistTo });
  try {
    await persistReviewedSourceReceipts(database.driver, [RECEIPT as unknown as Record<string, unknown>], NOW);
    await grantDiscoveryAdmissionPolicy(database.driver, POLICY, "fixture reviewer", NOW);
    await initializePilotBudget(database.driver, bounded, activationSha256, NOW);
    const journal = PilotEmergencyJournal.open(process.cwd(), bounded, activationSha256, { root: journalRoot, enroll: true });
    journal.claimLaunch();
    journal.markReady();
    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256, true,
      new Date(Date.parse(NOW) + 300_000).toISOString(), NOW);
    await database.driver.run("UPDATE discovery_control SET automation_enabled=1,admission_enabled=1 WHERE id=1");
    await database.driver.run("UPDATE discovery_pilot_lock SET owner='running-pilot',activation_sha256=? WHERE id=1", [activationSha256]);
    await database.driver.run("UPDATE discovery_scheduler_lock SET owner='running-scheduler',cycle_key='running-cycle' WHERE id=1");
    // Simulate ordinary lane exhaustion; emergency escrow is already included.
    await database.driver.run(`UPDATE discovery_pilot_budget SET used_remote_db_calls=1000,
      used_remote_db_command_bytes=8000000,used_remote_db_result_bytes=8000000 WHERE id=1`);
  } finally {
    event("parent-initial-dispose-start");
    await database.dispose();
    event("parent-initial-dispose-finished");
  }
  const argv = ["--import", "./tests/helpers/native-network-jail.mjs", "--import", "tsx",
    "tests/helpers/pilot-stop-process.ts", persistTo, envelopePath, journalRoot, lifecyclePath];
  event("parent-child-spawn-start");
  const child = await promisify(execFile)(process.execPath, argv, { cwd: process.cwd(), maxBuffer: 2_000_000 });
  event("parent-child-close-exit0");
  assert.match(child.stdout, /stopped_verified/);
  assert.match(child.stdout, /owned-D1-dispose-finished/);
  t.diagnostic(JSON.stringify({ child_argv: [process.execPath, ...argv], actual_exit: 0, stdout: child.stdout }));
  event("parent-reopen-start");
  const reopened = await MiniflareD1Driver.create({ persistTo });
  event("parent-reopen-finished");
  try {
    const [control] = await reopened.query<{ stopped: number; automation_enabled: number; admission_enabled: number }>(
      "SELECT stopped,automation_enabled,admission_enabled FROM discovery_control WHERE id=1");
    assert.deepEqual(control, { stopped: 1, automation_enabled: 0, admission_enabled: 0 });
    const [leases] = await reopened.query<{ pilot_owner: string; scheduler_owner: string }>(`SELECT
      (SELECT owner FROM discovery_pilot_lock WHERE id=1) AS pilot_owner,
      (SELECT owner FROM discovery_scheduler_lock WHERE id=1) AS scheduler_owner`);
    assert.deepEqual(leases, { pilot_owner: "running-pilot", scheduler_owner: "running-scheduler" });
    let driverOpens = 0;
    const dependencies = { createDriver: () => { driverOpens += 1; return reopened; }, emergencyJournalRoot: journalRoot,
      env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: activationSha256 }, now: () => new Date(NOW), writeOutput: () => undefined };
    const competitors = await Promise.all(Array.from({ length: 3 }, () => runIndependentPilotStop(["--envelope", envelopePath], dependencies)));
    assert.deepEqual(competitors, [0, 0, 0], "three independent invocations share the same remaining issuance fence");
    assert.equal(driverOpens, 3);
    await assert.rejects(runIndependentPilotStop(["--envelope", envelopePath], dependencies), /activation_remote_db_emergency_reserve_exhausted/);
    assert.equal(driverOpens, 3, "the repeated stop is refused before even opening D1, not by an unaccounted ledger write");
    const [budget] = await reopened.query<{ emergency_used_statements: number; emergency_used_calls: number;
      used_remote_db_calls: number; used_remote_db_command_bytes: number; used_remote_db_result_bytes: number }>(
      `SELECT emergency_used_statements,emergency_used_calls,used_remote_db_calls,
        used_remote_db_command_bytes,used_remote_db_result_bytes FROM discovery_pilot_budget WHERE id=1`);
    assert.deepEqual(budget, { emergency_used_statements: 16, emergency_used_calls: 28,
      used_remote_db_calls: 1_000, used_remote_db_command_bytes: 8_000_000, used_remote_db_result_bytes: 8_000_000 });
    const reopenedJournal = PilotEmergencyJournal.open(process.cwd(), bounded, activationSha256, { root: journalRoot });
    assert.throws(() => reopenedJournal.claimLaunch(), /activation_pilot_launch_already_issued_use_stop/);
  } finally {
    event("parent-final-dispose-start");
    await reopened.dispose();
    event("parent-final-dispose-finished");
  }
});

test("failed emergency-stop readback is surfaced even when no lease remains", async (t) => {
  const database = await activatedFixtureDatabase();
  try {
    const inputEnvelope = envelope();
    const activationSha256 = "4".repeat(64);
    const deadlineAt = new Date(Date.parse(NOW) + 60_000).toISOString();
    await initializePilotBudget(database.driver, inputEnvelope, activationSha256, NOW);
    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256, true, deadlineAt, NOW);
    const racingDriver: D1Driver = {
      query: (sql, params) => database.driver.query(sql, params),
      run: (sql, params) => database.driver.run(sql, params),
      batch: async (statements) => {
        const results = await database.driver.batch(statements);
        await database.driver.run("UPDATE discovery_control SET automation_enabled=1 WHERE id=1");
        return results;
      },
    };
    const metered = await testMeter(t, racingDriver, activationSha256, inputEnvelope);
    await assert.rejects(finalizePilotWindow({ driver: metered, envelope: inputEnvelope,
      activationSha256, at: NOW, stop: true }), /activation_emergency_stop_readback_mismatch/);
    const [lock] = await database.driver.query<{ owner: string | null }>(
      "SELECT owner FROM discovery_scheduler_lock WHERE id=1");
    assert.equal(lock?.owner, null);
    const [control] = await database.driver.query<{ automation_enabled: number; stopped: number }>(
      "SELECT automation_enabled,stopped FROM discovery_control WHERE id=1");
    assert.deepEqual(control, { automation_enabled: 1, stopped: 1 },
      "the competing state remains visible so the worker cannot claim cleanup proof");
  } finally { await database.dispose(); }
});

test("pilot logical-storage ceiling includes existing job content and refuses before a cycle", async () => {
  const database = await activatedFixtureDatabase();
  try {
    await database.driver.run("INSERT INTO jobs (id,title,description) VALUES (?,?,?)",
      ["large-fixture-job", "Fixture", "x".repeat(110_000)]);
    const base = envelope();
    const bounded = envelope({ budgets: { ...base.budgets,
      max_bytes_per_cycle: 100, max_total_bytes: 300, max_storage_bytes: 100_000,
    } });
    const result = await runCadencedDiscoveryPilot({
      driver: database.driver, envelope: bounded, activationSha256: "7".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS, manifestEntries: [], manifestPath: "manifest/boards.json", fixtures: true,
      now: () => new Date(NOW), sleep: async () => undefined,
    });
    assert.equal(result.state, "failed");
    assert.equal(result.error, "activation_retained_storage_budget_exhausted");
    assert.equal(result.cycles.length, 0, "storage headroom is checked before opening a scheduled cycle");
    const [cycles] = await database.driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_cycles");
    assert.equal(Number(cycles?.count), 0);
  } finally { await database.dispose(); }
});

test("durable global stop during cadence prevents the next automatically scheduled cycle", async () => {
  const database = await activatedFixtureDatabase();
  try {
    let clockMs = Date.parse(NOW);
    let stopped = false;
    const result = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: envelope(),
      activationSha256: "f".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      now: () => new Date(clockMs),
      sleep: async (milliseconds) => {
        clockMs += milliseconds;
        if (!stopped) {
          stopped = true;
          await database.driver.run("UPDATE discovery_control SET stopped=1 WHERE id=1");
        }
      },
    });
    assert.equal(result.state, "stopped", result.error ?? undefined);
    assert.equal(result.cycles.length, 1);
    const [count] = await database.driver.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM discovery_cycles WHERE cycle_key LIKE ?",
      [`pilot.${"f".repeat(12)}.%`],
    );
    assert.equal(count?.n, 1);
  } finally { await database.dispose(); }
});

test("pilot collection makes zero requests to synchronized sources outside the hash-bound policy", async () => {
  const sourceReceipts = [RECEIPT, UNLISTED_RECEIPT];
  const database = await scopeFixtureDatabase(sourceReceipts);
  try {
    const transport = {
      requests: [] as string[],
      async get(url: string) {
        this.requests.push(url);
        if (url === UNLISTED_RECEIPT.url) throw new Error("offline_unlisted_source_request");
        return { status: 200, body: "{}" };
      },
    };
    const result = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(sourceReceipts),
      activationSha256: "1".repeat(64),
      sourceReceipts,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(NOW),
      sleep: async () => undefined,
    });
    assert.equal(result.state, "completed", result.error ?? undefined);
    assert.deepEqual(transport.requests, [RECEIPT.url],
      "a synced public_page receipt is metadata, not collection authority");
  } finally { await database.dispose(); }
});

test("pilot refresh makes zero canonical requests for an unadmitted baseline board", async () => {
  const database = await activatedFixtureDatabase();
  const baselineBoard = oneApprovedGreenhouseManifestBoard();
  const observedNativeRequests = nativeNetworkCalls();
  const requestStart = observedNativeRequests.length;
  try {
    const result = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(SOURCE_RECEIPTS),
      activationSha256: "2".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS,
      manifestEntries: [baselineBoard],
      manifestPath: "manifest/boards.json",
      fixtures: false,
      transport: {
        requests: [] as string[],
        async get(url: string) { return { status: 200, body: "{}" }; },
      },
      collectors: sourceCollectors(),
      now: () => new Date(NOW),
      sleep: async () => undefined,
    });
    assert.equal(result.state, "completed", result.error ?? undefined);
    assert.deepEqual(observedNativeRequests.slice(requestStart), [],
      "provider membership and a synced baseline manifest entry do not grant board refresh permission");
  } finally {
    await database.dispose();
  }
});

test("pilot rejects empty, missing, or tampered source scope before any request", async () => {
  let fetches = 0;
  const transport = { requests: [] as string[], async get(url: string) {
    fetches += 1;
    this.requests.push(url);
    throw new Error("offline_scope_fetch_must_not_run");
  } };

  const missingDatabase = await activatedFixtureDatabase();
  try {
    await assert.rejects(runCadencedDiscoveryPilot({
      driver: missingDatabase.driver,
      envelope: scopedEnvelope(SOURCE_RECEIPTS),
      activationSha256: "3".repeat(64),
      sourceReceipts: [],
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(NOW),
      sleep: async () => undefined,
    }), /activation_source_receipt_set_hash_mismatch/);
  } finally { await missingDatabase.dispose(); }
  assert.equal(fetches, 0);

  const emptyDatabase = await activatedFixtureDatabase();
  try {
    const emptyEnvelope = JSON.parse(JSON.stringify(envelope())) as ReturnType<typeof envelope>;
    emptyEnvelope.admission_policy.permitted_sources = [];
    await assert.rejects(runCadencedDiscoveryPilot({
      driver: emptyDatabase.driver,
      envelope: emptyEnvelope,
      activationSha256: "4".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(NOW),
      sleep: async () => undefined,
    }), /discovery_admission_policy_invalid/);
  } finally { await emptyDatabase.dispose(); }
  assert.equal(fetches, 0);

  const tamperedDatabase = await activatedFixtureDatabase();
  try {
    await tamperedDatabase.driver.run(
      "UPDATE discovery_policy_grants SET policy_json=? WHERE policy_sha256=?",
      [JSON.stringify({ ...POLICY, permitted_sources: [UNLISTED_RECEIPT.source_id] }), POLICY_SHA256],
    );
    await assert.rejects(runCadencedDiscoveryPilot({
      driver: tamperedDatabase.driver,
      envelope: envelope(),
      activationSha256: "5".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(NOW),
      sleep: async () => undefined,
    }), /activation_policy_grant_inactive/);
  } finally { await tamperedDatabase.dispose(); }
  assert.equal(fetches, 0, "empty, missing, and hash-mismatched scope fail before the transport seam");
});

test("pilot restart and resume keep the same receipt-bound collection restriction", async () => {
  const sourceReceipts = [RECEIPT, UNLISTED_RECEIPT];
  const database = await scopeFixtureDatabase(sourceReceipts);
  const transport = {
    requests: [] as string[],
    async get(url: string) {
      this.requests.push(url);
      if (url === UNLISTED_RECEIPT.url) throw new Error("offline_unlisted_source_request");
      return { status: 200, body: "{}" };
    },
  };
  try {
    let firstClock = Date.parse(NOW);
    const first = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(sourceReceipts, 3),
      activationSha256: "6".repeat(64),
      sourceReceipts,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(firstClock),
      sleep: async () => { throw new Error("simulated_worker_restart"); },
    });
    assert.equal(first.state, "failed");
    assert.deepEqual(transport.requests, [RECEIPT.url]);

    let resumedClock = Date.parse(NOW);
    const resumed = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(sourceReceipts, 3),
      activationSha256: "6".repeat(64),
      sourceReceipts,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(resumedClock),
      sleep: async (milliseconds) => { resumedClock += milliseconds; },
    });
    assert.equal(resumed.state, "completed", resumed.error ?? undefined);
    assert.equal(resumed.cycles.length, 2);
    assert.deepEqual(transport.requests, [RECEIPT.url, RECEIPT.url, RECEIPT.url]);

    const replay = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(sourceReceipts, 3),
      activationSha256: "6".repeat(64),
      sourceReceipts,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(resumedClock),
      sleep: async () => undefined,
    });
    assert.equal(replay.cycles.length, 0);
    assert.deepEqual(transport.requests, [RECEIPT.url, RECEIPT.url, RECEIPT.url]);
  } finally { await database.dispose(); }
});

test("pilot refresh ingests only a policy-bound net-new board and ignores injected baseline entries", async () => {
  const database = await activatedFixtureDatabase();
  const baselineBoard = oneApprovedGreenhouseManifestBoard();
  const transport = {
    requests: [] as string[],
    async get(url: string) {
      this.requests.push(url);
      return { status: 200, body: "{}" };
    },
  };
  try {
    const { boardId } = await admitSyntheticPilotBoard(database.driver);
    assert.notEqual(baselineBoard.board_id, boardId);
    const [admission] = await database.driver.query<{
      receipt_origin: string; policy_sha256: string; admission_sha256: string; receipt_json: string;
    }>(
      `SELECT board_receipt.receipt_origin, board_receipt.policy_sha256,
         admission.receipt_sha256 AS admission_sha256, admission.receipt_json
       FROM discovery_board_receipts AS board_receipt JOIN discovery_admissions AS admission
         ON admission.provider=board_receipt.provider AND admission.board_id=board_receipt.board_id
       WHERE admission.provider='greenhouse' AND admission.board_id=?`,
      [boardId],
    );
    assert.equal(admission?.receipt_origin, "admission_policy");
    assert.equal(admission?.policy_sha256, POLICY_SHA256);
    assert.match(admission?.admission_sha256 ?? "", /^[a-f0-9]{64}$/);
    assert.match(admission?.receipt_json ?? "", /pilot-fixture-cleared-source|policy_sha256/);

    const result = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(SOURCE_RECEIPTS),
      activationSha256: "7".repeat(64),
      sourceReceipts: SOURCE_RECEIPTS,
      manifestEntries: [baselineBoard],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: sourceCollectors(),
      now: () => new Date(NOW),
      sleep: async () => undefined,
    });
    assert.equal(result.state, "completed", result.error ?? undefined);
    assert.deepEqual(transport.requests, [RECEIPT.url]);
    const [refreshed] = await database.driver.query<{ last_successful_at: string | null; jobs: number }>(
      `SELECT board_sources.last_successful_at,
         (SELECT COUNT(*) FROM jobs WHERE jobs.provider=board_sources.provider AND jobs.board_id=board_sources.board_id) AS jobs
       FROM board_sources WHERE provider='greenhouse' AND board_id=?`,
      [boardId],
    );
    assert.equal(refreshed?.last_successful_at, NOW);
    assert.ok(Number(refreshed?.jobs ?? 0) > 0, "the policy-bound net-new board reaches whole-board ingest");
    const [baselineRefresh] = await database.driver.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM board_sources WHERE provider=? AND board_id=?",
      [baselineBoard.provider, baselineBoard.board_id],
    );
    assert.equal(Number(baselineRefresh?.count ?? 0), 0, "injected baseline board never reaches ingest");
  } finally { await database.dispose(); }
});

test("pilot scheduler refuses injected refresh callbacks without its internal scope fence", async () => {
  const database = await activatedFixtureDatabase();
  let refreshCalls = 0;
  let fetchCalls = 0;
  try {
    await assert.rejects(runScheduledDiscoveryStep({
      driver: database.driver,
      cycleKey: "injected-pilot-refresh-scope",
      sourceReceipts: SOURCE_RECEIPTS,
      now: () => NOW,
      transport: {
        requests: [],
        async get() { fetchCalls += 1; throw new Error("unexpected injected fetch"); },
      },
      pilotExecution: {
        activationSha256: "8".repeat(64),
        owner: "untrusted-test-owner",
        deadlineAt: NOW,
        policySha256: POLICY_SHA256,
        sourceReceiptsSha256: SOURCE_RECEIPTS_SHA256,
      },
      refreshApprovedBoards: async () => { refreshCalls += 1; return {}; },
    }), /activation_pilot_refresh_scope_unavailable/);
    assert.equal(refreshCalls, 0);
    assert.equal(fetchCalls, 0);
  } finally { await database.dispose(); }
});

test("pilot injected collectors cannot use an allowed receipt transport to fetch another source host", async () => {
  const sourceReceipts = [RECEIPT, UNLISTED_RECEIPT];
  const database = await scopeFixtureDatabase(sourceReceipts);
  const transport = {
    requests: [] as string[],
    async get(url: string) {
      this.requests.push(url);
      return { status: 200, body: "{}" };
    },
  };
  try {
    const result = await runCadencedDiscoveryPilot({
      driver: database.driver,
      envelope: scopedEnvelope(sourceReceipts),
      activationSha256: "9".repeat(64),
      sourceReceipts,
      manifestEntries: [],
      manifestPath: "manifest/boards.json",
      fixtures: true,
      transport,
      collectors: {
        [POLICY_SOURCE_ID]: async (_receipt, scopedTransport) => {
          await scopedTransport.get(UNLISTED_RECEIPT.url);
          return [];
        },
      },
      now: () => new Date(NOW),
      sleep: async () => undefined,
    });
    assert.equal(result.state, "completed", result.error ?? undefined);
    assert.deepEqual(transport.requests, [], "the request is refused before an injected transport sees it");
  } finally { await database.dispose(); }
});

test("pilot queued operations refuse sources outside the policy before injected transport is called", async () => {
  const sourceReceipts = [RECEIPT, UNLISTED_RECEIPT];
  const database = await scopeFixtureDatabase(sourceReceipts);
  const activationSha256 = "a".repeat(64);
  const owner = "pilot-operation-scope-owner";
  const deadlineAt = new Date(Date.parse(NOW) + 300_000).toISOString();
  const transport = { requests: [] as string[], async get(url: string) {
    this.requests.push(url);
    throw new Error("offline_outside_policy_operation_fetch");
  } };
  try {
    const inputEnvelope = scopedEnvelope(sourceReceipts);
    await initializePilotBudget(database.driver, inputEnvelope, activationSha256, NOW);
    const submitted = await submitDiscoveryOperation(database.driver, {
      criteria: { status: "open" },
      sources: [UNLISTED_RECEIPT.source_id],
      max_operations: 1,
    }, "pilot-scope-client", "pilot-scope-operation-0001", NOW);
    assert.equal(submitted.status, 202);
    await setPilotWindowActive(database.driver, activationSha256, activationSha256, POLICY_SHA256,
      true, deadlineAt, NOW);
    await database.driver.run(
      `UPDATE discovery_pilot_lock SET activation_sha256=?, owner=?, lease_until=?, started_at=?, deadline_at=? WHERE id=1`,
      [activationSha256, owner, deadlineAt, NOW, deadlineAt],
    );
    const result = await runOneDiscoveryOperation(database.driver, {
      now: () => NOW,
      sourceReceipts,
      transport,
      pilotExecution: {
        activationSha256,
        owner,
        deadlineAt,
        policySha256: POLICY_SHA256,
        sourceReceiptsSha256: inputEnvelope.target.source_receipts_sha256,
      },
    });
    assert.equal(result?.state, "refused");
    assert.equal(result?.stage, "permission_refusal");
    assert.deepEqual(transport.requests, []);
  } finally { await database.dispose(); }
});

test("standalone scheduled collection uses the active hash-bound policy as its source allowlist", async () => {
  const sourceReceipts = [RECEIPT, UNLISTED_RECEIPT];
  const database = await scopeFixtureDatabase(sourceReceipts);
  const transport = {
    requests: [] as string[],
    async get(url: string) {
      this.requests.push(url);
      return { status: 200, body: "{}" };
    },
  };
  try {
    const schedulerOptions = {
      driver: database.driver,
      cycleKey: "standalone-active-policy-scope",
      sourceReceipts,
      transport,
      collectors: sourceCollectors(),
      now: () => NOW,
      refreshApprovedBoards: async () => ({}),
    };
    let result = await runScheduledDiscoveryStep(schedulerOptions);
    for (let step = 0; step < sourceReceipts.length + 2 && result.state === "running"; step += 1) {
      result = await runScheduledDiscoveryStep(schedulerOptions);
    }
    assert.equal(result.state, "completed", JSON.stringify(result));
    assert.deepEqual(transport.requests, [RECEIPT.url]);
  } finally { await database.dispose(); }
});

test("standalone scheduler with admission enabled but missing policy scope fails before collection", async () => {
  const database = await createTestDatabase();
  await persistReviewedSourceReceipts(database.driver,
    [RECEIPT, UNLISTED_RECEIPT] as unknown as Record<string, unknown>[], NOW);
  await database.driver.run(
    "UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, stopped=0, admission_policy_sha256='' WHERE id=1",
  );
  const transport = { requests: [] as string[], async get(url: string) {
    this.requests.push(url);
    throw new Error("offline_missing_policy_scope_fetch");
  } };
  try {
    const result = await runScheduledDiscoveryStep({
      driver: database.driver,
      cycleKey: "standalone-missing-policy-scope",
      sourceReceipts: [RECEIPT, UNLISTED_RECEIPT],
      transport,
      collectors: sourceCollectors(),
      now: () => NOW,
      refreshApprovedBoards: async () => ({}),
    });
    assert.equal(result.state, "failed");
    assert.equal(result.error, "discovery_admission_scope_missing");
    assert.deepEqual(transport.requests, []);
  } finally { await database.dispose(); }
});
