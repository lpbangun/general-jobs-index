import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { MiniflareD1Driver, type D1BindingLike } from "../src/db/d1-driver";
import { runCli } from "../src/clients/cli";
import { handleMcpMessage } from "../src/clients/mcp";
import { canonicalEndpoint } from "../src/lib/ats-adapters";
import { CANONICAL_VERIFIER_USER_AGENT } from "../src/lib/uas";
import { createHttpTransport, WIKIDATA_EMPLOYER_SOURCE_ID, wikidataEmployerRequestUrl, type SourceCollector } from "../src/discovery/collectors";
import { DISCOVERY_ADMISSION_POLICY_VERSION, validateAdmissionPolicy, type ProviderAdmissionRule } from "../src/discovery/admission";
import { canonicalJson, sha256 } from "../src/discovery/operations";
import {
  mergePilotSourceReceipts,
  parseDiscoveryPilotEnvelope,
  PILOT_AUTHORIZED_ACTIONS,
  PILOT_DATABASE_NAME,
  PILOT_WORKER_URL,
  sourceReceiptSetSha256,
  type DiscoveryPilotEnvelope,
} from "../src/discovery/pilot";
import { runRemoteDiscoveryPilot } from "../src/discovery/pilot-cli";
import { PILOT_D1_BOOTSTRAP_CALLS } from "../src/discovery/pilot";
import { loadSourceReceipts } from "../src/discovery/sources";
import { parseWikidataEmployerEvidence } from "../src/discovery/collectors";
import type { SourceReceipt } from "../src/discovery/types";
import worker from "../src/serve/worker";

const ACCOUNT_ID = "b".repeat(32);
const DATABASE_ID = "c91f7a0a-9609-4f74-b65a-a0a3c1f8ebe1";
const WORKER_SHA = "a".repeat(40);
const SOURCE_CONTENT_SHA256 = "d".repeat(64);
const CANDIDATE_BUNDLE_SHA256 = "e".repeat(64);
const ORIGIN = new URL(canonicalEndpoint("greenhouse", "pilot-bootstrap-probe")).origin;
const FIELDS: ProviderAdmissionRule["permitted_fields"] = [
  "apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title",
];
const RULE: ProviderAdmissionRule = {
  api_scope: "canonical_public_job_postings",
  api_origin: ORIGIN,
  robots_url: `${ORIGIN}/robots.txt`,
  terms_url: "https://greenhouse.example/terms",
  redistribution: "metadata_only",
  permitted_fields: FIELDS,
  evidence_rule: "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot",
  max_rps: 0.5,
  honor_retry_after: true,
};
const WIKI_RECEIPT: SourceReceipt = {
  source_id: WIKIDATA_EMPLOYER_SOURCE_ID,
  kind: "sector_directory",
  url: "https://query.wikidata.org/sparql",
  robots_url: "https://query.wikidata.org/robots.txt",
  terms_url: "https://www.wikidata.org/wiki/Wikidata:Terms_of_Use",
  access_mode: "public_page",
  reviewed_by: "synthetic offline source reviewer; fixture only",
  reviewed_at: "2026-10-01T06:00:00.000Z",
};

function syntheticEnvelope(sourceReceiptsSha256: string): DiscoveryPilotEnvelope {
  const policy = validateAdmissionPolicy({
    version: DISCOVERY_ADMISSION_POLICY_VERSION,
    max_admissions_per_cycle: 3,
    minimum_us_eligible_jobs: 1,
    permitted_sources: ["remoteok-api", WIKIDATA_EMPLOYER_SOURCE_ID],
    permitted_providers: ["greenhouse"],
    provider_rules: { greenhouse: RULE },
  });
  const policySha256 = createHash("sha256").update(canonicalJson(policy)).digest("hex");
  return parseDiscoveryPilotEnvelope({
    format: "gji.discovery.pilot.v3",
    approval: {
      status: "approved",
      reference: "SYNTHETIC OFFLINE TEST ONLY; NO LIVE AUTHORITY",
      approved_by: "synthetic-test-reviewer",
      approved_at: "2026-10-01T06:59:00.000Z",
    },
    actions: [...PILOT_AUTHORIZED_ACTIONS],
    admission_policy: policy,
    supplemental_source_receipts: [WIKI_RECEIPT],
    target: {
      account_id: ACCOUNT_ID,
      database_name: PILOT_DATABASE_NAME,
      database_id: DATABASE_ID,
      worker_url: PILOT_WORKER_URL,
      base_git_sha: WORKER_SHA,
      source_content_sha256: SOURCE_CONTENT_SHA256,
      candidate_bundle_sha256: CANDIDATE_BUNDLE_SHA256,
      policy_sha256: policySha256,
      source_receipts_sha256: sourceReceiptsSha256,
    },
    window: { duration_seconds: 900, interval_seconds: 300, max_cycles: 3 },
    budgets: {
      max_requests_per_cycle: 500,
      max_bytes_per_cycle: 2_000_000,
      max_runtime_ms: 600_000,
      max_candidates_per_cycle: 100,
      max_operations_per_tick: 0,
      max_total_requests: 1_500,
      max_total_bytes: 6_000_000,
      max_total_runtime_ms: 1_800_000,
      max_total_candidates: 300,
      max_total_admissions: 9,
      max_total_operations: 0,
      max_remote_db_calls: 50_000,
      max_remote_db_command_bytes: 200_000_000,
      max_remote_db_result_bytes: 10_000_000,
      max_client_requests_per_minute: 5,
      max_global_requests_per_minute: 50,
      max_concurrent_pilots: 1,
      max_concurrent_operations: 1,
      max_concurrent_requests_per_host: 1,
      max_host_requests_per_second: 0.5,
      max_storage_bytes: 100_000_000,
      max_retained_candidates: 100_000,
      max_retained_admissions: 100_000,
      max_retained_denials: 100_000,
      max_retained_operations: 10_000,
      max_retained_cycles: 10_000,
      max_retained_signals: 100_000,
      max_retained_size_evidence: 10_000,
    },
  });
}

test("v3 policy and supplemental-receipt changes fail closed before any target probe or D1 open", async () => {
  const baseline = loadSourceReceipts("manifest/sources.json");
  const sourceSetHash = await sourceReceiptSetSha256(mergePilotSourceReceipts(baseline, [WIKI_RECEIPT]));
  const valid = syntheticEnvelope(sourceSetHash);
  assert.throws(() => parseDiscoveryPilotEnvelope({
    ...valid,
    admission_policy: { ...valid.admission_policy, max_admissions_per_cycle: 2 },
  }), /activation_admission_policy_hash_mismatch/);
  assert.throws(() => parseDiscoveryPilotEnvelope({
    ...valid,
    supplemental_source_receipts: [{ ...WIKI_RECEIPT, access_mode: "awaiting_permission" }],
  }), /activation_supplemental_source_receipt_unapproved/);

  const directory = await mkdtemp(join(tmpdir(), "gji-pilot-preflight-"));
  try {
    const tampered = {
      ...valid,
      target: { ...valid.target, source_receipts_sha256: "0".repeat(64) },
    };
    const path = join(directory, "tampered-receipt-set.json");
    const bytes = Buffer.from(JSON.stringify(tampered));
    await writeFile(path, bytes);
    let effects = 0;
    await assert.rejects(runRemoteDiscoveryPilot(["--envelope", path], {
      cwd: process.cwd(),
      env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: createHash("sha256").update(bytes).digest("hex") },
      runCommand: async () => { effects += 1; throw new Error("target probe must not occur"); },
      fetchImpl: async () => { effects += 1; throw new Error("worker request must not occur"); },
      createDriver: () => { effects += 1; throw new Error("D1 must not open"); },
      writeOutput: () => undefined,
    }), /activation_source_receipt_set_hash_mismatch/);
    assert.equal(effects, 0, "all policy and full receipt-set checks precede account/API/D1 effects");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("one synthetic envelope bootstraps fresh local D1, consumes its supplemental Wiki receipt in three periodic cycles, and refreshes eight sectors", async () => {
  const sourceManifestBefore = readFileSync("manifest/sources.json");
  const baseline = loadSourceReceipts("manifest/sources.json");
  assert.equal(baseline.length, 13);
  assert.deepEqual(Object.fromEntries(["public_page", "awaiting_permission", "manual_import"].map((mode) =>
    [mode, baseline.filter((receipt) => receipt.access_mode === mode).length])),
  { public_page: 6, awaiting_permission: 5, manual_import: 2 });
  const sourceReceipts = mergePilotSourceReceipts(baseline, [WIKI_RECEIPT]);
  const fullReceiptHash = await sourceReceiptSetSha256(sourceReceipts);
  const envelope = syntheticEnvelope(fullReceiptHash);
  const envelopeBytes = Buffer.from(JSON.stringify(envelope));
  const activationSha256 = createHash("sha256").update(envelopeBytes).digest("hex");
  const directory = await mkdtemp(join(tmpdir(), "gji-pilot-bootstrap-"));
  const envelopePath = join(directory, "synthetic-envelope.json");
  await writeFile(envelopePath, envelopeBytes);

  const miniflare = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: { DB: "general-jobs-index" },
  }));
  try {
    const binding = (await miniflare.getD1Database("DB")) as unknown as D1BindingLike;
    const driver = MiniflareD1Driver.fromBinding(binding);
    const workerEnv = { DB: binding } as unknown as Cloudflare.Env;
    const preexistingTables = await driver.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('discovery_control','discovery_policy_grants','discovery_source_receipts') ORDER BY name",
    );
    assert.deepEqual(preexistingTables, [], "no helper pre-seeds the fresh database, grant, or supplemental receipt");

    const industryBody = readFileSync(
      new URL("../fixtures/discovery/providers/wikidata-industry-expansion.json", import.meta.url), "utf8",
    );
    const industries = parseWikidataEmployerEvidence(JSON.parse(industryBody));
    assert.equal(industries.length, 9);
    const wikidataRequest = wikidataEmployerRequestUrl(WIKI_RECEIPT.url);
    const directoryRequests: string[] = [];
    const sourceTransport = {
      requests: directoryRequests,
      async get(url: string) {
        directoryRequests.push(url);
        assert.equal(url, wikidataRequest, "runtime source collector stays at the receipt's exact endpoint/query");
        return { status: 200, body: industryBody };
      },
    };
    const collectors: Record<string, SourceCollector> = {
      "hn-who-is-hiring": async () => [],
      "himalayas-remote-jobs": async () => [],
      "arbeitnow-job-board": async () => [],
      "nyc-jobs-postings": async () => [],
      "cambridge-lca-perm-open-data": async () => [],
      "remoteok-api": async (receipt, _transport, context) => industries.map((industry, index) => {
        const boardId = `industry-${String(index + 1).padStart(2, "0")}`;
        const domain = industry.domain;
        return {
          source_id: receipt.source_id,
          employer: industry.employer_label,
          domain,
          sector: "",
          links: index === 8 ? [`https://${domain}/careers`] :
            [`https://boards.greenhouse.io/${boardId}`, `https://${domain}/careers`],
          evidence_url: `https://remoteok.com/remote-jobs/synthetic-${boardId}`,
          collected_at: context.collectedAt,
        };
      }),
    };
    const verificationTransport = createHttpTransport({
      allowedHosts: ["boards-api.greenhouse.io"],
      userAgent: CANONICAL_VERIFIER_USER_AGENT,
      maxRequests: 100,
      maxTotalBytes: 20_000_000,
      maxResponseBytes: 10_000_000,
      maxRedirects: 0,
      resolveAddresses: async (host) => {
        assert.equal(host, "boards-api.greenhouse.io");
        return ["93.184.216.34"];
      },
      requestPinned: async (url) => {
        const match = url.pathname.match(/^\/v1\/boards\/(industry-[0-9]{2})\/jobs$/);
        assert.ok(match, `unexpected canonical verification path ${url.pathname}`);
        assert.equal(url.searchParams.get("content"), "true");
        const payload = readFileSync(`fixtures/discovery/boards/greenhouse/${match[1]}.json`, "utf8");
        return new Response(payload, { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const commandTrace: string[] = [];
    let deployObserved = false;
    let clockMs = Date.parse("2026-10-01T07:00:00.000Z");
    const runCommand = async (command: string, args: readonly string[]) => {
      commandTrace.push(`${command} ${args.join(" ")}`);
      if (command === "git" && args[0] === "rev-parse") {
        return { code: 0, stdout: `${WORKER_SHA}\n`, stderr: "" };
      }
      if (command === "pnpm" && args[0] === "candidate:identity") {
        return { code: 0, stdout: JSON.stringify({ identity_kind: "gji.candidate.identity.v3", base_git_sha: WORKER_SHA,
          source_content_sha256: SOURCE_CONTENT_SHA256, candidate_bundle_sha256: CANDIDATE_BUNDLE_SHA256 }), stderr: "" };
      }
      if (command === "wrangler" && args[0] === "whoami") {
        return { code: 0, stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: ACCOUNT_ID }] }), stderr: "" };
      }
      if (command === "wrangler" && args[0] === "d1") {
        return { code: 0, stdout: JSON.stringify([{ uuid: DATABASE_ID, name: PILOT_DATABASE_NAME }]), stderr: "" };
      }
      if (command === "node" && args[0] === "scripts/deploy-worker.mjs") {
        const [grant] = await driver.query<{ policy_sha256: string; approved_by: string; approved_at: string }>(
          "SELECT policy_sha256, approved_by, approved_at FROM discovery_policy_grants WHERE revoked_at IS NULL",
        );
        assert.equal(grant?.policy_sha256, envelope.target.policy_sha256);
        assert.equal(grant?.approved_by, envelope.approval.approved_by);
        assert.equal(grant?.approved_at, envelope.approval.approved_at);
        const [control] = await driver.query<{ automation_enabled: number; admission_enabled: number; stopped: number; admission_policy_sha256: string }>(
          "SELECT automation_enabled, admission_enabled, stopped, admission_policy_sha256 FROM discovery_control WHERE id=1",
        );
        assert.deepEqual(control, { automation_enabled: 0, admission_enabled: 0, stopped: 0,
          admission_policy_sha256: envelope.target.policy_sha256 }, "schema and grant bootstrap preserve disabled defaults");
        const sourceModes = await driver.query<{ access_mode: string; count: number }>(
          "SELECT access_mode, COUNT(*) AS count FROM discovery_source_receipts GROUP BY access_mode ORDER BY access_mode",
        );
        assert.deepEqual(sourceModes, [
          { access_mode: "awaiting_permission", count: 5 },
          { access_mode: "manual_import", count: 2 },
          { access_mode: "public_page", count: 7 },
        ], "the extra reviewed Wiki source does not promote any baseline awaiting/manual receipt");
        const [boardCount] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_board_receipts");
        const [admissionCount] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_admissions");
        assert.equal(Number(boardCount?.count), 0, "no per-board receipt is seeded");
        assert.equal(Number(admissionCount?.count), 0, "no admission is seeded");
        assert.deepEqual(args.slice(0, 4), ["scripts/deploy-worker.mjs", "--activation-envelope-sha256", activationSha256,
          "--source-content-sha256"]);
        deployObserved = true;
        return { code: 0, stdout: "synthetic deploy-helper command captured; no deployment performed", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected mocked command ${command} ${args.join(" ")}` };
    };
    const output: string[] = [];
    const workerFetch: typeof fetch = async () => {
      assert.equal(deployObserved, true, "deployed-worker identity probe follows only the captured deploy action");
      const [control] = await driver.query<{ automation_enabled: number; admission_enabled: number }>(
        "SELECT automation_enabled, admission_enabled FROM discovery_control WHERE id=1",
      );
      assert.deepEqual(control, { automation_enabled: 0, admission_enabled: 0 },
        "the control path remains disabled until the worker reports exact identity");
      return new Response(JSON.stringify({ data: {
        deployed_sha: WORKER_SHA,
        deployed_content_sha256: SOURCE_CONTENT_SHA256,
        deployed_bundle_sha256: CANDIDATE_BUNDLE_SHA256,
      } }), { status: 200 });
    };

    const exitCode = await runRemoteDiscoveryPilot(["--envelope", envelopePath], {
      cwd: process.cwd(),
      env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: activationSha256 },
      runCommand,
      fetchImpl: workerFetch,
      createDriver: () => driver,
      emergencyJournalRoot: join(directory, "emergency-issuance"),
      fixtures: true,
      manifestEntries: [],
      transport: sourceTransport,
      collectors,
      verificationTransport,
      verificationHostPacer: async () => undefined,
      now: () => new Date(clockMs),
      sleep: async (milliseconds) => { clockMs += milliseconds; },
      writeOutput: (text) => output.push(text),
    });
    assert.equal(exitCode, 0, output[0] ?? "synthetic pilot CLI did not complete");
    const result = JSON.parse(output[0]!) as { state: string; cycles: Array<{ state: string }>; total_admissions: number };
    assert.equal(result.state, "completed");
    assert.equal(result.cycles.length, 3);
    assert.ok(result.cycles.every((cycle) => cycle.state === "completed"), JSON.stringify(result.cycles));
    assert.equal(result.total_admissions, 8);
    assert.equal(directoryRequests.length, 3, "real scheduled cycles run the built-in receipt-bound Wiki collector once each");
    assert.ok(directoryRequests.every((url) => url === wikidataRequest));
    assert.ok(commandTrace.findIndex((call) => call.startsWith("node scripts/deploy-worker.mjs")) >
      commandTrace.findIndex((call) => call.startsWith("wrangler d1")), "schema, source sync, and policy grant precede deploy");

    const [storedWiki] = await driver.query<{ receipt_sha256: string; access_mode: string }>(
      "SELECT receipt_sha256, access_mode FROM discovery_source_receipts WHERE source_id=?", [WIKIDATA_EMPLOYER_SOURCE_ID],
    );
    assert.equal(storedWiki?.receipt_sha256, createHash("sha256").update(canonicalJson(WIKI_RECEIPT)).digest("hex"));
    assert.equal(storedWiki?.access_mode, "public_page");
    const [control] = await driver.query<{ automation_enabled: number; admission_enabled: number; stopped: number; admission_policy_sha256: string }>(
      "SELECT automation_enabled, admission_enabled, stopped, admission_policy_sha256 FROM discovery_control WHERE id=1",
    );
    assert.deepEqual(control, { automation_enabled: 0, admission_enabled: 0, stopped: 0,
      admission_policy_sha256: envelope.target.policy_sha256 }, "terminal cleanup leaves controls disabled");
    const [budget] = await driver.query<{ window_active: number; reserved_requests: number; reserved_bytes: number; reserved_runtime_ms: number; used_remote_db_calls: number }>(
      "SELECT window_active, reserved_requests, reserved_bytes, reserved_runtime_ms, used_remote_db_calls FROM discovery_pilot_budget WHERE id=1",
    );
    assert.equal(Number(budget?.window_active), 0);
    assert.equal(Number(budget?.reserved_requests), 0);
    assert.equal(Number(budget?.reserved_bytes), 0);
    assert.equal(Number(budget?.reserved_runtime_ms), 0);
    assert.ok(Number(budget?.used_remote_db_calls) > PILOT_D1_BOOTSTRAP_CALLS,
      "schema, sync, grant, scheduled collection, refresh, and terminal D1 calls are metered");
    const [lock] = await driver.query<{ owner: string | null; lease_until: string | null }>(
      "SELECT owner, lease_until FROM discovery_pilot_lock WHERE id=1",
    );
    assert.deepEqual(lock, { owner: null, lease_until: null }, "finite pilot releases its durable lease");
    const [launch] = await driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM discovery_launch_registry");
    assert.equal(Number(launch?.n), 127);
    const [launchCollision] = await driver.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM discovery_admissions AS admission JOIN discovery_launch_registry AS launch
       ON lower(admission.employer_domain)=launch.domain_key OR lower(trim(admission.employer_domain))=launch.employer_key`,
    );
    assert.equal(Number(launchCollision?.n), 0, "all127 identities remain excluded from net-new admission");
    const admissions = await driver.query<{ board_id: string }>(
      "SELECT board_id FROM discovery_admissions WHERE cohort='net_new' ORDER BY board_id",
    );
    assert.equal(admissions.length, 8);
    const sectors = await driver.query<{ sector: string; boards: number }>(
      `SELECT jobs.sector, COUNT(DISTINCT jobs.board_id) AS boards FROM jobs
       JOIN discovery_admissions USING (provider, board_id) WHERE discovery_admissions.cohort='net_new'
       GROUP BY jobs.sector ORDER BY jobs.sector`,
    );
    assert.equal(new Set(sectors.filter((row) => row.sector !== "Other" && row.boards > 0).map((row) => row.sector)).size, 8,
      `eight evidence-supported job sectors are refreshed from complete canonical board fixtures: ${JSON.stringify(sectors)}`);
    const [sizeEvidence] = await driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM employer_size_evidence");
    assert.equal(Number(sizeEvidence?.n), 0, "fixtures do not fabricate employer-size evidence");
    assert.deepEqual(readFileSync("manifest/sources.json"), sourceManifestBefore,
      "the frozen production-13 manifest bytes stay unchanged");

    const [policyJob] = await driver.query<{
      id: string; title: string; provider: string; board_id: string; description: string | null;
      summary: string; canonical_url: string; apply_url: string;
    }>(`SELECT jobs.id, jobs.title, jobs.provider, jobs.board_id, jobs.description, jobs.summary,
         jobs.canonical_url, jobs.apply_url FROM jobs
       JOIN discovery_admissions AS admission USING (provider, board_id)
       WHERE admission.cohort='net_new' ORDER BY jobs.id LIMIT 1`);
    assert.ok(policyJob, "the live scheduler/ingest path produced a policy-admitted job for the public read API test");
    const policySourceText = "GJI_LOCAL_CLOSEOUT_METAONLY_SOURCE_SENTINEL_20261001_6d9acb19";
    assert.equal(policyJob.description, policySourceText);
    assert.equal(policyJob.summary, policyJob.description, "the stored summary is derived from source text");
    assert.match(policyJob.title, /Synthetic fixture role/);
    const [policyBoard] = await driver.query<{
      receipt_origin: string; receipt_json: string; receipt_sha256: string; policy_sha256: string;
    }>("SELECT receipt_origin, receipt_json, receipt_sha256, policy_sha256 FROM discovery_board_receipts WHERE provider=? AND board_id=?",
      [policyJob.provider, policyJob.board_id],
    );
    assert.equal(policyBoard?.receipt_origin, "admission_policy");
    assert.equal(policyBoard?.policy_sha256, envelope.target.policy_sha256);
    assert.match(policyBoard?.receipt_sha256 ?? "", /^[a-f0-9]{64}$/);
    assert.equal(await sha256(canonicalJson(JSON.parse(policyBoard!.receipt_json))), policyBoard!.receipt_sha256,
      "the stored policy-derived receipt bytes match their persisted digest");
    assert.equal(JSON.parse(policyBoard!.receipt_json).redistribution, "metadata_only",
      "the actual policy-derived board receipt is metadata-only");

    const homeResponse = await worker.fetch(new Request("http://127.0.0.1/?q=fixture"), workerEnv);
    assert.equal(homeResponse.status, 200);
    const homeHtml = await homeResponse.text();
    assert.match(homeHtml, /Synthetic fixture role 1/, "a title-only search finds the policy-admitted posting");
    assert.doesNotMatch(homeHtml, /GJI_LOCAL_CLOSEOUT_METAONLY_SOURCE_SENTINEL_20261001_6d9acb19/,
      "homepage HTML must withhold the source-derived summary while retaining the policy-permitted title");

    const localWorkerFetch: typeof fetch = async (input, init) =>
      worker.fetch(new Request(input, init), workerEnv);
    const detailResponse = await worker.fetch(new Request(
      `http://127.0.0.1/api/v1/jobs/${encodeURIComponent(policyJob.id)}?fields=full`,
    ), workerEnv);
    assert.equal(detailResponse.status, 200);
    const detailBody = await detailResponse.json() as { data: Record<string, unknown> };
    assert.equal(detailBody.data.summary, "");
    assert.equal(detailBody.data.description, undefined);
    assert.equal(detailBody.data.canonical_url, policyJob.canonical_url);
    assert.equal(detailBody.data.apply_url, policyJob.apply_url,
      "the policy-permitted canonical application link remains public");

    const searchResponse = await worker.fetch(new Request(
      "http://127.0.0.1/api/v1/search?q=Synthetic&fields=full&limit=100",
    ), workerEnv);
    assert.equal(searchResponse.status, 200);
    const searchBody = await searchResponse.json() as { data: Array<Record<string, unknown>> };
    const searchedPolicyJob = searchBody.data.find((row) => row.id === policyJob.id);
    assert.ok(searchedPolicyJob, "internal FTS still finds a policy-admitted row by its stored source-derived summary");
    assert.equal(searchedPolicyJob.summary, "");
    assert.equal(searchedPolicyJob.description, undefined);
    assert.equal(searchedPolicyJob.canonical_url, policyJob.canonical_url);
    assert.equal(searchedPolicyJob.apply_url, policyJob.apply_url);
    assert.ok(!JSON.stringify(searchBody).includes(policySourceText),
      "search result projection never returns the stored source text");

    const changesResponse = await worker.fetch(new Request(
      "http://127.0.0.1/api/v1/changes?limit=100",
    ), workerEnv);
    assert.equal(changesResponse.status, 200);
    const changesBody = await changesResponse.json() as { data: Array<Record<string, unknown>> };
    const policyChange = changesBody.data.find((row) => row.job_id === policyJob.id);
    assert.ok(policyChange, "the retained policy-admitted job event remains in the public change feed");
    assert.equal(policyChange.description, "");
    assert.equal(policyChange.source_url, policyJob.canonical_url,
      "the canonical posting link remains in the change feed");
    assert.ok(!JSON.stringify(changesBody).includes(policySourceText),
      "change projection withholds source text without deleting internal history");

    const cliOutput: string[] = [];
    const cliErrors: string[] = [];
    assert.equal(await runCli([
      "search", "--base-url", "http://127.0.0.1", "--q", "Synthetic", "--fields", "full", "--limit", "100",
    ], { fetchImpl: localWorkerFetch, writeOut: (text) => cliOutput.push(text), writeError: (text) => cliErrors.push(text) }), 0,
    cliErrors.join(""));
    const cliSearch = JSON.parse(cliOutput.join("")) as { data: Array<Record<string, unknown>> };
    const cliPolicyJob = cliSearch.data.find((row) => row.id === policyJob.id);
    assert.ok(cliPolicyJob);
    assert.equal(cliPolicyJob.summary, "");
    assert.equal(cliPolicyJob.description, undefined);
    assert.equal(cliPolicyJob.apply_url, policyJob.apply_url);

    cliOutput.length = 0;
    assert.equal(await runCli([
      "job", "--base-url", "http://127.0.0.1", "--id", policyJob.id, "--fields", "full",
    ], { fetchImpl: localWorkerFetch, writeOut: (text) => cliOutput.push(text), writeError: (text) => cliErrors.push(text) }), 0,
    cliErrors.join(""));
    const cliDetail = JSON.parse(cliOutput.join("")) as { data: Record<string, unknown> };
    assert.equal(cliDetail.data.summary, "");
    assert.equal(cliDetail.data.description, undefined);
    assert.equal(cliDetail.data.apply_url, policyJob.apply_url);

    cliOutput.length = 0;
    assert.equal(await runCli([
      "changes", "--base-url", "http://127.0.0.1", "--limit", "100",
    ], { fetchImpl: localWorkerFetch, writeOut: (text) => cliOutput.push(text), writeError: (text) => cliErrors.push(text) }), 0,
    cliErrors.join(""));
    const cliChanges = JSON.parse(cliOutput.join("")) as { data: Array<Record<string, unknown>> };
    const cliPolicyChange = cliChanges.data.find((row) => row.job_id === policyJob.id);
    assert.ok(cliPolicyChange);
    assert.equal(cliPolicyChange.description, "");
    assert.equal(cliPolicyChange.source_url, policyJob.canonical_url);

    const callMcp = async (id: number, name: string, args: Record<string, unknown>) => {
      const reply = await handleMcpMessage({
        jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
      }, { baseUrl: "http://127.0.0.1", fetchImpl: localWorkerFetch });
      const result = reply?.result as { isError: boolean; structuredContent: unknown } | undefined;
      assert.ok(result);
      assert.equal(result.isError, false);
      return result.structuredContent as { data: Array<Record<string, unknown>> } | { data: Record<string, unknown> };
    };
    const mcpSearch = await callMcp(1, "search_jobs", { q: "Synthetic", limit: 100, fields: "full" }) as {
      data: Array<Record<string, unknown>>;
    };
    const mcpPolicyJob = mcpSearch.data.find((row) => row.id === policyJob.id);
    assert.ok(mcpPolicyJob);
    assert.equal(mcpPolicyJob.summary, "");
    assert.equal(mcpPolicyJob.description, undefined);
    assert.equal(mcpPolicyJob.apply_url, policyJob.apply_url);
    const mcpDetail = await callMcp(2, "get_job_details", { job_id: policyJob.id, fields: "full" }) as {
      data: Record<string, unknown>;
    };
    assert.equal(mcpDetail.data.summary, "");
    assert.equal(mcpDetail.data.description, undefined);
    assert.equal(mcpDetail.data.apply_url, policyJob.apply_url);
    const mcpChanges = await callMcp(3, "read_changes", { limit: 100 }) as {
      data: Array<Record<string, unknown>>;
    };
    const mcpPolicyChange = mcpChanges.data.find((row) => row.job_id === policyJob.id);
    assert.ok(mcpPolicyChange);
    assert.equal(mcpPolicyChange.description, "");
    assert.equal(mcpPolicyChange.source_url, policyJob.canonical_url);
  } finally {
    console.info("pilot-bootstrap-owned-Miniflare-dispose-start");
    await miniflare.dispose();
    console.info("pilot-bootstrap-owned-Miniflare-dispose-finished");
    await rm(directory, { recursive: true, force: true });
    console.info("pilot-bootstrap-owned-fixture-directory-removed");
  }
});
