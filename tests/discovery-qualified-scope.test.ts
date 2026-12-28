import assert from "node:assert/strict";
import { test } from "node:test";
import { validateAdmissionPolicy, verifyCanonicalBoard, storeReviewedDiscoveryBoardReceipt, DISCOVERY_ADMISSION_POLICY_VERSION } from "../src/discovery/admission";
import { selectPilotLaunchRefreshEntries } from "../src/discovery/scheduler";
import { sourceAttribution, requiresSourceAttribution } from "../src/discovery/source-attribution";
import { collectHimalayasJobs, createFixtureTransport } from "../src/discovery/collectors";
import { loadSourceReceipts } from "../src/discovery/sources";
import { loadManifest } from "../src/ingest/manifest";
import { runIngestCycle } from "../src/ingest/run";
import { canonicalEndpoint } from "../src/lib/ats-adapters";
import { readJobById } from "../src/serve/search";
import { projectJobRow } from "../src/serve/rows";
import { readChanges } from "../src/serve/changes";
import { createTestDatabase } from "./helpers/d1";

const RULE = {
  api_scope: "canonical_public_job_postings",
  api_origin: "https://api.lever.co",
  robots_url: "https://api.lever.co/robots.txt",
  terms_url: "https://publisher.example/third-party-grant",
  redistribution: "metadata_only",
  permitted_fields: ["apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title"],
  evidence_rule: "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot",
  max_rps: 0.5,
  honor_retry_after: true,
};
const LEGACY = {
  version: DISCOVERY_ADMISSION_POLICY_VERSION,
  max_admissions_per_cycle: 3,
  minimum_us_eligible_jobs: 1,
  permitted_sources: ["synthetic-cleared-source"],
  permitted_providers: ["lever"],
  provider_rules: { lever: RULE },
};
const SCOPED = { ...LEGACY, refresh_launch_providers: ["lever"], provider_rules: { lever: { ...RULE, max_postings_per_board: 2 } } };

function posting(id: number) {
  return { id: String(id), text: `Role ${id}`, categories: { location: "San Francisco, CA", commitment: "Full-time" },
    hostedUrl: `https://jobs.lever.co/bounded-synthetic-board/${id}`, description: "Private description." };
}

test("explicit launch refresh extension preserves the original absent-field policy shape and exclusion", () => {
  const policy = validateAdmissionPolicy(LEGACY);
  assert.equal("refresh_launch_providers" in policy, false);
  assert.equal("max_postings_per_board" in policy.provider_rules.lever!, false);
  assert.deepEqual(selectPilotLaunchRefreshEntries(loadManifest("manifest/boards.json"), policy), []);
  assert.equal(JSON.stringify(policy), JSON.stringify(LEGACY));
});

test("launch refresh selects only approved public-page boards in explicit capped provider scope", () => {
  const entries = loadManifest("manifest/boards.json");
  const policy = validateAdmissionPolicy(SCOPED);
  const selected = selectPilotLaunchRefreshEntries(entries, policy);
  const expected = entries.filter((entry) => entry.provider === "lever" && entry.review_status === "approved" &&
    entry.permission?.access_mode === "public_page");
  assert.equal(selected.length, expected.length);
  assert.ok(selected.length > 0);
  assert.ok(selected.every((entry) => entry.provider === "lever" && entry.redistribution === "metadata_only"));
  const board = selected[0]!;
  assert.deepEqual(selectPilotLaunchRefreshEntries([
    { ...board, review_status: "pending" }, { ...board, review_status: "retired" },
    { ...board, permission: { ...board.permission!, access_mode: "awaiting_permission" } },
  ], policy), []);
});

test("scope extensions reject missing caps, out-of-policy providers, duplicate scope, and unsafe cap values", () => {
  for (const input of [
    { ...LEGACY, refresh_launch_providers: ["lever"] },
    { ...SCOPED, refresh_launch_providers: ["greenhouse"] },
    { ...SCOPED, refresh_launch_providers: ["lever", "lever"] },
    { ...SCOPED, refresh_launch_providers: [] },
    ...[0, -1, 1.5, 2001, null, "2"].map((cap) => ({
      ...SCOPED, provider_rules: { lever: { ...RULE, max_postings_per_board: cap } },
    })),
    { ...SCOPED, ignored_scope: ["greenhouse"] },
  ]) assert.throws(() => validateAdmissionPolicy(input), /policy_invalid/);
});

test("canonical admission verifier refuses an oversized complete board rather than truncating it", async () => {
  const endpoint = canonicalEndpoint("lever", "bounded-synthetic-board");
  const transport = createFixtureTransport({ [endpoint]: { status: 200, body: JSON.stringify([posting(1), posting(2), posting(3)]) } });
  const result = await verifyCanonicalBoard({ provider: "lever", board_id: "bounded-synthetic-board" },
    validateAdmissionPolicy(SCOPED).provider_rules.lever!, { maxRequests: 2, maxBytes: 10000, maxRuntimeMs: 10000 },
    "2026-10-08T12:00:00Z", async () => undefined, transport, async () => undefined);
  assert.equal(result.verified, false);
  assert.equal(result.jobs, 0);
  assert.match(result.error ?? "", /posting_limit_exceeded/);
  assert.equal(result.requests, 1);
});

test("whole-board refresh cap fails without freshness advance or manufactured closures", async () => {
  const database = await createTestDatabase();
  try {
    const original = loadManifest("manifest/boards.json").find((entry) => entry.provider === "lever" && entry.review_status === "approved")!;
    const entry = { ...original, board_id: "bounded-synthetic-board", employer: "Synthetic bounded employer", domain: "bounded.example",
      careers_url: "https://jobs.lever.co/bounded-synthetic-board", rate_limit: { ...original.rate_limit!, max_rps: 10000 } };
    let jobs = [posting(1), posting(2)];
    const fetcher = (async () => new Response(JSON.stringify(jobs), { status: 200 })) as typeof fetch;
    const first = await runIngestCycle({ driver: database.driver, runKey: "bounded-first", manifestEntries: [entry],
      fixtures: false, writeBackManifest: false, fetcher, maxCanonicalPostingsByProvider: { lever: 2 },
      clock: () => "2026-10-08T12:00:00.000Z" });
    assert.equal(first.summary?.verified, 2);
    jobs = [posting(1), posting(2), posting(3)];
    const second = await runIngestCycle({ driver: database.driver, runKey: "bounded-second", manifestEntries: [entry],
      fixtures: false, writeBackManifest: false, fetcher, maxCanonicalPostingsByProvider: { lever: 2 },
      clock: () => "2026-10-08T12:30:00.000Z" });
    assert.equal(second.summary?.verified, 0);
    assert.equal(second.summary?.closed, 0);
    assert.equal(second.summary?.boards.failed, 1);
    assert.match(second.summary?.receipts[0]?.error ?? "", /posting_limit_exceeded/);
    const stored = await database.driver.query<{ status: string; last_verified_at: string }>("SELECT status, last_verified_at FROM jobs");
    assert.equal(stored.length, 2);
    assert.ok(stored.every((row) => row.status === "open" && row.last_verified_at === "2026-10-08T12:00:00.000Z"));
    for (const limit of [0, -1, 2001, NaN]) {
      await assert.rejects(runIngestCycle({ driver: database.driver, runKey: "bounded-invalid",
        manifestEntries: [], maxCanonicalPostingsByProvider: { lever: limit } }), /posting_limit_invalid/);
    }
  } finally { await database.dispose(); }
});

test("source credit preserves publisher URL exactly and rejects host/scheme/credential substitutions", () => {
  const url = "https://remoteOK.com/remote-jobs/example?ref=x";
  assert.deepEqual(sourceAttribution("remoteok-api", url), { name: "Remote OK", url });
  assert.equal(requiresSourceAttribution("remoteok-api"), true);
  assert.equal(requiresSourceAttribution("himalayas-remote-jobs"), true);
  for (const url of ["javascript:alert(1)", "http://remoteok.com/job", "https://remoteok.com.evil.example/job",
    "https://user@remoteok.com/job", "https://remoteok.com:8443/job", "https://remoteok.com/job\n"]) {
    assert.equal(sourceAttribution("remoteok-api", url), null);
  }
});

test("Himalayas uses bounded max20 cursor requests, preserving the original credit and employer link", async () => {
  const receipt = loadSourceReceipts("manifest/sources.json").find((item) => item.source_id === "himalayas-remote-jobs")!;
  const first = "https://himalayas.app/jobs/api?limit=20";
  const second = first + "&cursor=a%26b";
  const job = { companyName: "Synthetic company", applicationLink: "https://employer.example/careers",
    guid: "https://himalayas.app/companies/synthetic/jobs/example" };
  const transport = createFixtureTransport({
    [first]: { status: 200, body: JSON.stringify({ jobs: [job], nextCursor: "a&b" }) },
    [second]: { status: 200, body: JSON.stringify({ jobs: [job], nextCursor: null }) },
  });
  const leads = await collectHimalayasJobs(receipt, transport, { collectedAt: "2026-10-08T12:00:00Z" });
  assert.deepEqual(transport.requests, [first, second]);
  assert.equal(leads.length, 2);
  assert.ok(leads.every((lead) => lead.evidence_url === job.guid && lead.links?.includes(job.applicationLink)));
  const cyclic = createFixtureTransport({
    [first]: { status: 200, body: JSON.stringify({ jobs: [job], nextCursor: "a&b" }) },
    [second]: { status: 200, body: JSON.stringify({ jobs: [job], nextCursor: "a&b" }) },
  });
  await assert.rejects(collectHimalayasJobs(receipt, cyclic, { collectedAt: "2026-10-08T12:00:00Z" }), /cursor_invalid/);
});

test("source credit is consistently projected from admitted provenance for full job and change details", async () => {
  const database = await createTestDatabase();
  try {
    const original = loadManifest("manifest/boards.json").find((entry) => entry.provider === "lever" && entry.review_status === "approved")!;
    const entry = { ...original, board_id: "bounded-synthetic-board", employer: "Synthetic credit employer", domain: "credit.example",
      careers_url: "https://jobs.lever.co/bounded-synthetic-board", redistribution: "metadata_only" as const };
    await storeReviewedDiscoveryBoardReceipt(database.driver, entry, "Synthetic offline reviewer", "2026-10-08T11:00:00Z");
    await runIngestCycle({ driver: database.driver, runKey: "credit-first", manifestEntries: [entry], fixtures: false,
      writeBackManifest: false, fetcher: (async () => new Response(JSON.stringify([posting(1)]))) as typeof fetch,
      clock: () => "2026-10-08T12:00:00.000Z" });
    await database.driver.run(`INSERT INTO discovery_admissions
      (provider,board_id,employer_domain,cohort,source_id,receipt_json,receipt_sha256,policy_version,admitted_at)
      VALUES ('lever','bounded-synthetic-board','credit.example','net_new','remoteok-api','{}',?,'synthetic','2026-10-08T12:00:00Z')`, ["a".repeat(64)]);
    await database.driver.run(`INSERT INTO discovery_candidates
      (candidate_id,lead_id,source_id,evidence_url,employer,domain,provider,board_id,resolution_state,verification_state,admission_state,first_seen_at,last_seen_at)
      VALUES ('credit-candidate','lead','remoteok-api','https://remoteok.com/remote-jobs/original','Synthetic credit employer','credit.example',
      'lever','bounded-synthetic-board','resolved','verified','admitted','2026-10-08T12:00:00Z','2026-10-08T12:00:00Z')`);
    const [id] = await database.driver.query<{ id: string }>("SELECT id FROM jobs");
    const row = await readJobById(database.driver, id!.id);
    assert.ok(row);
    const projected = projectJobRow(row, "full");
    assert.deepEqual(projected.discovery_source, { name: "Remote OK", url: "https://remoteok.com/remote-jobs/original" });
    assert.equal(projected.description, undefined, "credit never re-enables protected descriptions");
    const changes = await readChanges(database.driver, new URLSearchParams("limit=10"));
    assert.ok(changes.rows.length);
    assert.ok(changes.rows.every((change) => change.description === "" && change.discovery_source?.name === "Remote OK"));
  } finally { await database.dispose(); }
});
