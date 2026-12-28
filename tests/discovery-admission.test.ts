import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runIngestCycle } from "../src/ingest/run";
import {
  admitVerifiedCandidates,
  DISCOVERY_ADMISSION_POLICY_VERSION,
  grantDiscoveryAdmissionPolicy,
  verifyCanonicalBoard,
  type CandidateBoardVerifier,
  type ProviderAdmissionRule,
} from "../src/discovery/admission";
import {
  createFixtureTransport,
  createHttpTransport,
  parseWikidataEmployerEvidence,
  wikidataEmployerRequestUrl,
  WIKIDATA_EMPLOYER_SOURCE_ID,
  type SourceCollector,
} from "../src/discovery/collectors";
import { isLaunchRegistryEmployer, persistReviewedSourceReceipts, recordDiscoveryCandidate } from "../src/discovery/operations";
import { canonicalEndpoint } from "../src/lib/ats-adapters";
import { CANONICAL_VERIFIER_USER_AGENT } from "../src/lib/uas";
import type { ManifestBoard } from "../src/ingest/manifest";
import { runScheduledLocalCycle } from "../src/discovery/scheduler";
import { readCoverage } from "../src/serve/coverage";
import type { SourceReceipt } from "../src/discovery/types";
import { createTestDatabase } from "./helpers/d1";

const FIRST = "2026-09-30T12:30:00.000Z";
const SECOND = "2026-09-30T13:00:00.000Z";
const employer = "Never Listed Synthetic Employer";
const domain = "truly-new-synthetic-employer.example";
const boardId = "truly-new-synthetic-employer";
const sourceId = "synthetic-cleared-index";
const sourceUrl = "https://source.example/public-jobs.json";
const METADATA_FIELDS = ["apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title"] as const;
const EVIDENCE_RULE = "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot" as const;

function providerRule(provider: "greenhouse" | "ashby" | "personio"): ProviderAdmissionRule {
  const dynamic = provider === "personio";
  const origin = dynamic ? "https://{board_id}" : new URL(canonicalEndpoint(provider, "policy-probe")).origin;
  const robots = dynamic ? "https://{board_id}/robots.txt" : `${origin}/robots.txt`;
  return {
    api_scope: "canonical_public_job_postings",
    api_origin: origin,
    robots_url: robots,
    terms_url: `https://${provider}.example/terms`,
    redistribution: "metadata_only",
    permitted_fields: [...METADATA_FIELDS],
    evidence_rule: EVIDENCE_RULE,
    max_rps: 0.5,
    honor_retry_after: true,
  };
}

function admissionPolicy(
  providers: Array<"greenhouse" | "ashby" | "personio"> = ["greenhouse"],
  permittedSources: string[] = [sourceId],
  maxAdmissionsPerCycle = 1,
) {
  return {
    version: DISCOVERY_ADMISSION_POLICY_VERSION,
    max_admissions_per_cycle: maxAdmissionsPerCycle,
    minimum_us_eligible_jobs: 1,
    permitted_sources: permittedSources,
    permitted_providers: providers,
    provider_rules: Object.fromEntries(providers.map((provider) => [provider, providerRule(provider)])),
  };
}

const sourceReceipt: SourceReceipt = {
  source_id: sourceId,
  kind: "cleared_index",
  url: sourceUrl,
  robots_url: "https://source.example/robots.txt",
  terms_url: "https://source.example/terms",
  access_mode: "public_page",
  reviewed_by: "synthetic source reviewer",
  reviewed_at: FIRST,
  sectors: ["healthcare"],
};

test("one approved policy and one approved source receipt discover, verify, receipt, admit and whole-board ingest an absent-from-127 employer", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await persistReviewedSourceReceipts(driver, [sourceReceipt as unknown as Record<string, unknown>], FIRST);
    assert.equal(await isLaunchRegistryEmployer(driver, domain, employer), false,
      "the synthetic employer is genuinely absent from the frozen all-127 registry");
    const [before] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_board_receipts");
    assert.equal(Number(before?.count ?? 0), 0, "no per-employer board receipt is manually pre-seeded");

    await grantDiscoveryAdmissionPolicy(driver, admissionPolicy(), "synthetic policy approver", FIRST);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, stopped=0 WHERE id=1");

    const boardUrl = `https://boards.greenhouse.io/${boardId}`;
    const officialEmployerUrl = `https://${domain}/careers`;
    let discovered = 0;
    let verified = 0;
    const collectors: Record<string, SourceCollector> = {
      [sourceId]: async (receipt, transport, context) => {
        const response = await transport.get(receipt.url);
        assert.equal(response.status, 200);
        discovered += 1;
        return [{
          source_id: receipt.source_id,
          employer,
          domain,
          sector: "healthcare",
          title: "Registered Nurse",
          links: [boardUrl, officialEmployerUrl],
          evidence_url: "https://source.example/listing/net-new-employer-001",
          collected_at: context.collectedAt,
        }];
      },
    };
    const verifyCandidate: CandidateBoardVerifier = async (candidateBoard, rule, _allowance, observedAt, ensureActive) => {
      assert.equal(candidateBoard.provider, "greenhouse");
      assert.equal(rule.redistribution, "metadata_only");
      assert.equal(rule.max_rps, 0.25, "the envelope's stricter host ceiling clamps source-policy pacing");
      await ensureActive(1, 512);
      verified += 1;
      return {
        verified: true,
        endpoint: `https://boards-api.greenhouse.io/v1/boards/${boardId}/jobs?content=true`,
        jobs: 2,
        requests: 1,
        bytes: 512,
        observed_at: observedAt,
      };
    };
    const discoveryTransport = createFixtureTransport({
      [sourceUrl]: { status: 200, body: JSON.stringify([{ employer, board: boardUrl }]) },
    });
    const cycleInput = {
      driver,
      cycleKey: "synthetic-net-new-admission-cycle-0001",
      sourceReceipts: [sourceReceipt],
      manifestPath: "manifest/boards.json",
      manifestEntries: [] as ManifestBoard[],
      fixtures: true,
      transport: discoveryTransport,
      collectors,
      verifyCandidate,
      maxHostRequestsPerSecond: 0.25,
      now: () => FIRST,
    };
    let cycle = await runScheduledLocalCycle(cycleInput);
    for (let step = 0; step < 5 && cycle.state === "running"; step += 1) {
      cycle = await runScheduledLocalCycle(cycleInput);
    }
    assert.equal(cycle.state, "completed", cycle.error ?? "scheduled cycle completes after its durable checkpoints");
    assert.equal(discovered, 1, "the fixture collector discovered a source row without a manually seeded candidate");
    assert.equal(verified, 1, "verification follows the approved policy+source receipt and official-domain evidence");
    assert.deepEqual(discoveryTransport.requests, [sourceUrl]);

    const [candidate] = await driver.query<{ verification_state: string; admission_state: string }>(
      "SELECT verification_state, admission_state FROM discovery_candidates WHERE source_id=? AND domain=?",
      [sourceId, domain],
    );
    assert.deepEqual(candidate, { verification_state: "verified", admission_state: "admitted" });
    const [receiptRow] = await driver.query<{ receipt_json: string; receipt_origin: string; policy_sha256: string }>(
      "SELECT receipt_json, receipt_origin, policy_sha256 FROM discovery_board_receipts WHERE provider='greenhouse' AND board_id=?",
      [boardId],
    );
    assert.equal(receiptRow?.receipt_origin, "admission_policy");
    assert.match(receiptRow?.policy_sha256 ?? "", /^[a-f0-9]{64}$/);
    const manifestBoard = JSON.parse(receiptRow!.receipt_json) as ManifestBoard & { policy_derivation: Record<string, unknown> };
    assert.equal(manifestBoard.permission?.access_mode, "public_page");
    assert.equal(manifestBoard.permission?.rights_scope, "metadata_only");
    assert.equal(manifestBoard.rate_limit?.max_rps, 0.5);
    assert.equal(manifestBoard.policy_derivation.policy_sha256, receiptRow?.policy_sha256);
    assert.equal(manifestBoard.policy_derivation.official_employer_url, officialEmployerUrl);

    const [admissionReceipt] = await driver.query<{ cohort: string; receipt_json: string }>(
      "SELECT cohort, receipt_json FROM discovery_admissions WHERE provider='greenhouse' AND board_id=?",
      [boardId],
    );
    assert.equal(admissionReceipt?.cohort, "net_new");
    assert.match(admissionReceipt?.receipt_json ?? "", /synthetic policy approver|gji\.discovery\.admission\.v1/);
    assert.equal(await isLaunchRegistryEmployer(driver, domain, employer), false,
      "confidence and verification do not change launch-cohort membership");

    const [firstState] = await driver.query<{ jobs: number; last_successful_at: string | null }>(
      `SELECT (SELECT COUNT(*) FROM jobs WHERE provider='greenhouse' AND board_id=?) AS jobs,
        (SELECT last_successful_at FROM board_sources WHERE provider='greenhouse' AND board_id=?) AS last_successful_at`,
      [boardId, boardId],
    );
    assert.ok(Number(firstState?.jobs ?? 0) > 0, "the scheduled cycle runs a complete provider fixture, not a sampled import");
    assert.equal(firstState?.last_successful_at, FIRST);

    const secondRun = await runIngestCycle({
      driver,
      runKey: "synthetic-admission-second-refresh",
      manifestEntries: [manifestBoard],
      fixtures: true,
      writeBackManifest: false,
      clock: () => SECOND,
      logger: () => undefined,
    });
    assert.equal(secondRun.summary?.boards.approved, 1);
    assert.equal(secondRun.summary?.boards.ok, 1);
    assert.equal(secondRun.summary?.verified, Number(firstState?.jobs ?? 0),
      "the subsequent completed board cycle re-verifies all previously indexed postings");
    const [secondState] = await driver.query<{ jobs: number; last_successful_at: string | null; last_verified_at: string | null }>(
      `SELECT (SELECT COUNT(*) FROM jobs WHERE provider='greenhouse' AND board_id=?) AS jobs,
        (SELECT last_successful_at FROM board_sources WHERE provider='greenhouse' AND board_id=?) AS last_successful_at,
        (SELECT MAX(last_verified_at) FROM jobs WHERE provider='greenhouse' AND board_id=?) AS last_verified_at`,
      [boardId, boardId, boardId],
    );
    assert.equal(Number(secondState?.jobs ?? 0), Number(firstState?.jobs ?? 0), "refresh is idempotent and does not duplicate postings");
    assert.equal(secondState?.last_successful_at, SECOND);
    assert.equal(secondState?.last_verified_at, SECOND);
    const coverage = await readCoverage(driver, SECOND, SECOND);
    assert.ok(coverage.coverage.net_new_cohort.verified_open > 0,
      "only the policy-backed admission is attributed to the net-new cohort after ingestion");
  } finally {
    await dispose();
  }
});

test("source-stated industry evidence reaches eight job sectors through net-new whole-board admission and refresh without changing the seven-sector manifest", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const directoryReceipt: SourceReceipt = {
      source_id: WIKIDATA_EMPLOYER_SOURCE_ID,
      kind: "sector_directory",
      url: "https://query.wikidata.org/sparql",
      robots_url: "https://query.wikidata.org/robots.txt",
      terms_url: "https://www.wikidata.org/wiki/Wikidata:Terms_of_Use",
      access_mode: "public_page",
      reviewed_by: "test-only synthetic source review",
      reviewed_at: FIRST,
    };
    const reviewedSources = [sourceReceipt, directoryReceipt];
    await persistReviewedSourceReceipts(
      driver, reviewedSources as unknown as Record<string, unknown>[], FIRST,
    );
    await grantDiscoveryAdmissionPolicy(
      driver, admissionPolicy(["greenhouse"], [sourceId, WIKIDATA_EMPLOYER_SOURCE_ID], 3),
      "synthetic policy approver", FIRST,
    );
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, stopped=0 WHERE id=1");

    const industryBody = readFileSync(
      new URL("../fixtures/discovery/providers/wikidata-industry-expansion.json", import.meta.url), "utf8",
    );
    const industryRows = parseWikidataEmployerEvidence(JSON.parse(industryBody));
    assert.equal(industryRows.length, 9);
    const expectedJobSectors = [
      "Healthcare", "Biotechnology & Life Sciences", "Financial Technology", "Education Technology",
      "Hardware & Robotics", "Food & Commerce", "Logistics & Mobility", "Consumer", "Other",
    ];
    const sourceUrl = "https://source.example/public-jobs.json";
    const directoryUrl = wikidataEmployerRequestUrl(directoryReceipt.url);
    const fixtureTransport = createFixtureTransport({
      [sourceUrl]: { body: "fixture hiring index" },
      [directoryUrl]: { body: industryBody },
    });
    const discovered: string[] = [];
    const verified: string[] = [];
    const collectors: Record<string, SourceCollector> = {
      [sourceId]: async (receipt, transport, context) => {
        const response = await transport.get(receipt.url);
        assert.equal(response.status, 200);
        return industryRows.map((industry, index) => {
          const boardId = `industry-${String(index + 1).padStart(2, "0")}`;
          const employer = industry.employer_label;
          const domain = industry.domain;
          discovered.push(domain);
          return {
            source_id: receipt.source_id,
            employer,
            domain,
            sector: "",
            links: index === 8
              ? [`https://${domain}/careers`]
              : [`https://boards.greenhouse.io/${boardId}`, `https://${domain}/careers`],
            evidence_url: `https://source.example/listings/${boardId}`,
            collected_at: context.collectedAt,
          };
        });
      },
    };
    const verifyCandidate: CandidateBoardVerifier = async (board, rule, _allowance, observedAt, ensureActive) => {
      assert.equal(board.provider, "greenhouse");
      assert.equal(rule.redistribution, "metadata_only");
      await ensureActive(1, 512);
      verified.push(board.board_id);
      return {
        verified: true,
        endpoint: `https://boards-api.greenhouse.io/v1/boards/${board.board_id}/jobs?content=true`,
        jobs: 2,
        requests: 1,
        bytes: 512,
        observed_at: observedAt,
      };
    };

    const absentFromLaunch = await Promise.all(industryRows.map((row) =>
      isLaunchRegistryEmployer(driver, row.domain, row.employer_label)));
    assert.deepEqual(absentFromLaunch, Array(9).fill(false),
      "all fixture employers are net-new relative to all 127 baseline identities");
    const [beforeReceipts] = await driver.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM discovery_board_receipts",
    );
    assert.equal(Number(beforeReceipts?.n ?? 0), 0, "no per-board receipt is pre-seeded");

    let finalCycle = null as Awaited<ReturnType<typeof runScheduledLocalCycle>> | null;
    for (let cycleIndex = 1; cycleIndex <= 3; cycleIndex += 1) {
      const now = new Date(Date.parse(FIRST) + cycleIndex * 60_000).toISOString();
      const input = {
        driver,
        cycleKey: `synthetic-job-sector-refresh-cycle-${String(cycleIndex).padStart(4, "0")}`,
        sourceReceipts: reviewedSources,
        manifestPath: "manifest/boards.json",
        manifestEntries: [] as ManifestBoard[],
        fixtures: true,
        transport: fixtureTransport,
        collectors,
        verifyCandidate,
        now: () => now,
      };
      let cycle = await runScheduledLocalCycle(input);
      for (let step = 0; step < 6 && cycle.state === "running"; step += 1) {
        cycle = await runScheduledLocalCycle(input);
      }
      if (cycle.state !== "completed") {
        const debugCandidates = await driver.query<{ domain: string; sector: string; evidence_json: string; resolution_state: string }>(
          "SELECT domain, sector, evidence_json, resolution_state FROM discovery_candidates ORDER BY domain LIMIT 4",
        );
        assert.fail(`${JSON.stringify(cycle)}; candidates=${JSON.stringify(debugCandidates)}`);
      }
      finalCycle = cycle;
    }

    assert.equal(new Set(discovered).size, 9);
    assert.equal(new Set(verified).size, 8, "only the eight industries with a real legacy employer-sector mapping are admitted");
    const candidates = await driver.query<{
      domain: string; sector: string; admission_state: string; verification_state: string; resolution_state: string;
    }>(
      "SELECT domain, sector, admission_state, verification_state, resolution_state FROM discovery_candidates ORDER BY domain",
    );
    assert.equal(candidates.length, 9);
    const unknownCandidate = candidates.find((item) => item.domain === "industry-09.example");
    assert.deepEqual(unknownCandidate, {
      domain: "industry-09.example", sector: "", admission_state: "not_eligible",
      verification_state: "not_applicable", resolution_state: "unresolved",
    }, "an unsupported employer industry stays unknown and cannot be coerced into the seven-value manifest taxonomy");

    const [boardRows] = await driver.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM discovery_admissions WHERE cohort='net_new'",
    );
    assert.equal(Number(boardRows?.count ?? 0), 8);
    const admissions = await driver.query<{ board_id: string; receipt_json: string; receipt_sha256: string }>(
      "SELECT board_id, receipt_json, receipt_sha256 FROM discovery_admissions WHERE cohort='net_new'",
    );
    assert.equal(admissions.length, 8);
    for (const row of admissions) {
      const audit = JSON.parse(row.receipt_json) as {
        policy_sha256: string;
        employer_manifest_sector_evidence?: { sector: string; industry_labels: string[]; source_receipt_sha256: string };
        job_sector_evidence?: { sector: string; industry_labels: string[]; source_receipt_sha256: string };
        board_receipt: ManifestBoard;
      };
      assert.match(row.receipt_sha256, /^[a-f0-9]{64}$/);
      assert.match(audit.policy_sha256, /^[a-f0-9]{64}$/);
      assert.ok(audit.employer_manifest_sector_evidence, "seven-value employer sector is source-stated and auditable");
      assert.ok(audit.job_sector_evidence, "20-value job sector is separately source-stated and auditable");
      assert.equal(audit.employer_manifest_sector_evidence.source_receipt_sha256, audit.job_sector_evidence.source_receipt_sha256);
      assert.ok(audit.employer_manifest_sector_evidence.industry_labels.length > 0);
      assert.ok(audit.job_sector_evidence.industry_labels.length > 0);
      assert.ok(["healthcare", "finance", "education", "manufacturing", "retail", "hospitality", "logistics"].includes(audit.board_receipt.sector));
      assert.equal(audit.board_receipt.sector, audit.employer_manifest_sector_evidence.sector,
        "the admitted board retains the legacy manifest sector, not the jobs taxonomy label");
    }

    const sectors = await driver.query<{ sector: string; boards: number; rows: number }>(
      `SELECT jobs.sector, COUNT(DISTINCT jobs.board_id) AS boards, COUNT(*) AS rows
       FROM jobs JOIN discovery_admissions USING (provider, board_id)
       WHERE discovery_admissions.cohort='net_new' GROUP BY jobs.sector ORDER BY jobs.sector`,
    );
    const reached = sectors.filter((row) => row.sector !== "Other" && row.rows > 0).map((row) => row.sector);
    assert.equal(new Set(reached).size, 8,
      `eight distinct job-taxonomy sectors reached: ${reached.join(", ")}; rows=${JSON.stringify(sectors)}; audits=${JSON.stringify(admissions.map((row) => { const audit = JSON.parse(row.receipt_json) as { job_sector_evidence?: { sector?: string; industry_labels?: string[] } }; return [row.board_id, audit.job_sector_evidence?.sector, audit.job_sector_evidence?.industry_labels]; }))}; refresh=${JSON.stringify(finalCycle?.metrics.refresh)}`);
    assert.deepEqual(new Set(reached), new Set(expectedJobSectors.slice(0, 8)));
    assert.ok(sectors.every((row) => row.sector !== "healthcare" && row.sector !== "finance"),
      "the legacy employer-sector labels never leak into newly admitted job rows");
    assert.equal(finalCycle?.metrics.refresh &&
      ((finalCycle.metrics.refresh as Record<string, unknown>).job_sector as Record<string, unknown>).evidenced_boards, 8,
    "the subsequent full refresh reapplies all eight source-evidenced job sectors");

    const measuredAt = new Date(Date.parse(FIRST) + 3 * 60_000).toISOString();
    const syntheticSizeReceiptSha256 = createHash("sha256").update("synthetic-size-receipt-fixture-v1").digest("hex");
    await driver.run(`INSERT INTO employer_size_evidence
      (evidence_id,employer_domain,evidence_url,source_id,evidence_kind,headcount_min,headcount_max,source_text,receipt_sha256,observed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?,?,?)`, [
      "fixture-size-small", "industry-01.example", "https://size.example/fixtures/industry-01", "synthetic-size-fixture",
      "synthetic_reported_headcount", 20, 40, "Synthetic fixture headcount 20-40; not a live employer record.", syntheticSizeReceiptSha256, measuredAt,
      "fixture-size-unknown", "industry-02.example", "https://size.example/fixtures/industry-02", "synthetic-size-fixture",
      "synthetic_reported_headcount", 80, 120, "Synthetic fixture headcount 80-120; not a live employer record.", syntheticSizeReceiptSha256, measuredAt,
    ]);
    const coverage = await readCoverage(driver, measuredAt, measuredAt);
    assert.equal(coverage.coverage.net_new_cohort.employers, 8);
    for (const sector of expectedJobSectors.slice(0, 8)) {
      assert.ok(Number(coverage.coverage.verified_open_by_sector[sector] ?? 0) > 0, `${sector} is reachable in measured coverage`);
    }
    assert.equal(coverage.coverage.job_sector_taxonomy.length, 20);
    assert.equal(coverage.coverage.verified_open_sector_basis, "stable_job_row_sector_taxonomy_v1");
    assert.equal(coverage.coverage.employer_size.small.employers, 1,
      "one synthetic headcount fixture provides positive small-size evidence");
    assert.equal(coverage.coverage.employer_size.large.employers, 0);
    assert.equal(coverage.coverage.employer_size.unknown.employers, 7,
      "unknown size remains unknown when evidence is absent or between thresholds");
    assert.equal(coverage.coverage.employer_size.small.evidence[0]?.evidence_id, "fixture-size-small");
    assert.equal(coverage.coverage.employer_size.unknown.evidence[0]?.evidence_id, "fixture-size-unknown");
    assert.equal(coverage.coverage.employer_size.unknown.evidence[0]?.headcount_min, 80);
  } finally {
    await dispose();
  }
});

test("confidence cannot admit a provider outside the explicit policy grant", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await persistReviewedSourceReceipts(driver, [sourceReceipt as unknown as Record<string, unknown>], FIRST);
    await grantDiscoveryAdmissionPolicy(driver, admissionPolicy(["ashby"]), "synthetic policy approver", FIRST);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1 WHERE id=1");
    await recordDiscoveryCandidate(driver, {
      candidate_id: "no-policy-provider-candidate",
      lead_id: "high-confidence-but-unpermitted",
      source_id: sourceId,
      evidence_url: "https://source.example/listing/unreviewed",
      employer: "Unpermitted Candidate",
      domain: "unpermitted-candidate.example",
      sector: "healthcare",
      provider: "greenhouse",
      board_id: "unpermitted-candidate",
      careers_url: "https://job-boards.greenhouse.io/unpermitted-candidate",
      resolution_state: "resolved",
      verification_state: "not_checked",
      admission_state: "awaiting_receipt",
      evidence: { confidence: 1, links: ["https://unpermitted-candidate.example/careers"] },
      seen_at: FIRST,
    });
    let verificationCalls = 0;
    const result = await admitVerifiedCandidates(driver, FIRST, {
      maxRequests: 24, maxBytes: 10_000_000, maxRuntimeMs: 40_000,
    }, { verify: async () => {
      verificationCalls += 1;
      return { verified: true, endpoint: "https://example.invalid", jobs: 1, requests: 1, bytes: 1, observed_at: FIRST };
    } });
    assert.equal(verificationCalls, 0, "confidence cannot authorize a provider absent from the policy grant");
    assert.equal(result.admissions.length, 0);
    const [candidate] = await driver.query<{ admission_state: string }>(
      "SELECT admission_state FROM discovery_candidates WHERE candidate_id='no-policy-provider-candidate'",
    );
    assert.equal(candidate?.admission_state, "awaiting_receipt", "unsupported lanes remain awaiting review");
  } finally {
    await dispose();
  }
});

test("fair eligibility skips older unpermitted candidates and rotates through permitted retry lanes", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await persistReviewedSourceReceipts(driver, [sourceReceipt as unknown as Record<string, unknown>], FIRST);
    await grantDiscoveryAdmissionPolicy(driver, admissionPolicy(), "synthetic policy approver", FIRST);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1 WHERE id=1");
    const candidates = [
      { id: "a-unpermitted-oldest", provider: "ashby", board: "unpermitted-oldest" },
      { id: "z-permitted-a", provider: "greenhouse", board: "permitted-a" },
      { id: "z-permitted-b", provider: "greenhouse", board: "permitted-b" },
    ];
    for (const item of candidates) {
      const candidateDomain = `${item.board}.example`;
      await recordDiscoveryCandidate(driver, {
        candidate_id: item.id,
        lead_id: item.id,
        source_id: sourceId,
        evidence_url: `https://source.example/listing/${item.id}`,
        employer: item.board,
        domain: candidateDomain,
        sector: "healthcare",
        provider: item.provider,
        board_id: item.board,
        careers_url: `https://job-boards.greenhouse.io/${item.board}`,
        resolution_state: "resolved",
        verification_state: "not_checked",
        admission_state: "awaiting_receipt",
        evidence: { links: [`https://${candidateDomain}/careers`, `https://boards.greenhouse.io/${item.board}`] },
        seen_at: FIRST,
      });
    }
    const attempted: string[] = [];
    for (const at of [FIRST, "2026-09-30T12:32:00.000Z", "2026-09-30T12:34:00.000Z"]) {
      await admitVerifiedCandidates(driver, at, {
        maxRequests: 24, maxBytes: 10_000_000, maxRuntimeMs: 40_000,
      }, { verify: async (board, _rule, _allowance, observedAt) => {
        attempted.push(board.board_id);
        return {
          verified: false,
          endpoint: canonicalEndpoint(board.provider, board.board_id),
          jobs: 0,
          requests: 1,
          bytes: 64,
          observed_at: observedAt,
          failure_kind: "transient",
        };
      } });
    }
    assert.deepEqual(attempted, ["permitted-a", "permitted-b", "permitted-a"]);
  } finally {
    await dispose();
  }
});

test("403 is a durable terminal refusal for its board/source lane", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await persistReviewedSourceReceipts(driver, [sourceReceipt as unknown as Record<string, unknown>], FIRST);
    await grantDiscoveryAdmissionPolicy(driver, admissionPolicy(), "synthetic policy approver", FIRST);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1 WHERE id=1");
    await recordDiscoveryCandidate(driver, {
      candidate_id: "denied-board-candidate", lead_id: "denied-board-candidate", source_id: sourceId,
      evidence_url: "https://source.example/listing/denied", employer: "Denied Board", domain: "denied-board.example",
      sector: "healthcare", provider: "greenhouse", board_id: "denied-board",
      careers_url: "https://job-boards.greenhouse.io/denied-board", resolution_state: "resolved",
      verification_state: "not_checked", admission_state: "awaiting_receipt",
      evidence: { links: ["https://denied-board.example/careers", "https://boards.greenhouse.io/denied-board"] }, seen_at: FIRST,
    });
    let attempts = 0;
    const verify = async (_board: Parameters<CandidateBoardVerifier>[0], _rule: ProviderAdmissionRule,
      _allowance: Parameters<CandidateBoardVerifier>[2], observedAt: string) => {
      attempts += 1;
      return {
        verified: false, endpoint: "https://boards-api.greenhouse.io/v1/boards/denied-board/jobs?content=true",
        jobs: 0, requests: 1, bytes: 32, observed_at: observedAt, status: 403,
        retry_after_ms: null, failure_kind: "permission_denied" as const,
      };
    };
    await admitVerifiedCandidates(driver, FIRST, { maxRequests: 3, maxBytes: 1_000, maxRuntimeMs: 10_000 }, { verify });
    await admitVerifiedCandidates(driver, "2026-09-30T15:30:00.000Z", { maxRequests: 3, maxBytes: 1_000, maxRuntimeMs: 10_000 }, { verify });
    assert.equal(attempts, 1);
    const [candidate] = await driver.query<{ admission_state: string }>(
      "SELECT admission_state FROM discovery_candidates WHERE candidate_id='denied-board-candidate'",
    );
    const [denial] = await driver.query<{ http_status: number }>(
      "SELECT http_status FROM discovery_admission_denials WHERE provider='greenhouse' AND board_id='denied-board' AND source_id=?",
      [sourceId],
    );
    assert.equal(candidate?.admission_state, "refused");
    assert.equal(denial?.http_status, 403);
  } finally {
    await dispose();
  }
});

test("429 stores Retry-After cooldown and does not retry before that deadline", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    await persistReviewedSourceReceipts(driver, [sourceReceipt as unknown as Record<string, unknown>], FIRST);
    await grantDiscoveryAdmissionPolicy(driver, admissionPolicy(), "synthetic policy approver", FIRST);
    await driver.run("UPDATE discovery_control SET automation_enabled=1, admission_enabled=1 WHERE id=1");
    await recordDiscoveryCandidate(driver, {
      candidate_id: "throttled-board-candidate", lead_id: "throttled-board-candidate", source_id: sourceId,
      evidence_url: "https://source.example/listing/throttled", employer: "Throttled Board", domain: "throttled-board.example",
      sector: "healthcare", provider: "greenhouse", board_id: "throttled-board",
      careers_url: "https://job-boards.greenhouse.io/throttled-board", resolution_state: "resolved",
      verification_state: "not_checked", admission_state: "awaiting_receipt",
      evidence: { links: ["https://throttled-board.example/careers", "https://boards.greenhouse.io/throttled-board"] }, seen_at: FIRST,
    });
    let attempts = 0;
    const verify = async (_board: Parameters<CandidateBoardVerifier>[0], _rule: ProviderAdmissionRule,
      _allowance: Parameters<CandidateBoardVerifier>[2], observedAt: string) => {
      attempts += 1;
      return {
        verified: false, endpoint: "https://boards-api.greenhouse.io/v1/boards/throttled-board/jobs?content=true",
        jobs: 0, requests: 1, bytes: 64, observed_at: observedAt, status: 429,
        retry_after_ms: 120_000, failure_kind: "rate_limited" as const,
      };
    };
    const allowance = { maxRequests: 3, maxBytes: 1_000, maxRuntimeMs: 10_000 };
    await admitVerifiedCandidates(driver, FIRST, allowance, { verify });
    await admitVerifiedCandidates(driver, "2026-09-30T12:31:59.000Z", allowance, { verify });
    assert.equal(attempts, 1);
    const [cooldown] = await driver.query<{ cooldown_until: string }>(
      "SELECT cooldown_until FROM discovery_host_cooldowns WHERE hostname='boards-api.greenhouse.io'",
    );
    assert.equal(cooldown?.cooldown_until, "2026-09-30T12:32:00.000Z");
    await admitVerifiedCandidates(driver, "2026-09-30T12:32:01.000Z", allowance, { verify });
    assert.equal(attempts, 2, "the candidate can be retried after the server's bounded Retry-After expires");
  } finally {
    await dispose();
  }
});

test("canonical verifier preserves the Personio XML content type and canonical User-Agent through pinned transport", async () => {
  const xml = readFileSync(new URL("../fixtures/providers/personio-board.xml", import.meta.url), "utf8");
  let dnsCalls = 0;
  const transport = createHttpTransport({
    allowedHosts: ["acme.jobs.personio.de"],
    userAgent: CANONICAL_VERIFIER_USER_AGENT,
    maxRequests: 1,
    maxTotalBytes: 2_000_000,
    maxResponseBytes: 2_000_000,
    fetchImpl: async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("user-agent"), CANONICAL_VERIFIER_USER_AGENT);
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml; charset=utf-8" } });
    },
    resolveAddresses: async (host) => {
      dnsCalls += 1;
      assert.equal(host, "acme.jobs.personio.de");
      return ["93.184.216.34"];
    },
  });
  const result = await verifyCanonicalBoard(
    { provider: "personio", board_id: "acme.jobs.personio.de" }, providerRule("personio"),
    { maxRequests: 1, maxBytes: 2_000_000, maxRuntimeMs: 5_000 }, FIRST, async () => undefined, transport,
    async () => undefined,
  );
  assert.equal(dnsCalls, 1);
  assert.equal(result.verified, true, result.error ?? "Personio XML response passes the ported completeness gate");
  assert.equal(result.jobs, 2);
  assert.equal(result.requests, 1);
});

test("canonical verifier retains Retry-After for a bounded 429 cooldown", async () => {
  const host = "boards-api.greenhouse.io";
  const transport = createHttpTransport({
    allowedHosts: [host],
    userAgent: CANONICAL_VERIFIER_USER_AGENT,
    maxRequests: 1,
    maxTotalBytes: 128,
    maxResponseBytes: 128,
    fetchImpl: async () => new Response("throttled", {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "120" },
    }),
    resolveAddresses: async () => ["93.184.216.34"],
  });
  const result = await verifyCanonicalBoard(
    { provider: "greenhouse", board_id: boardId }, providerRule("greenhouse"),
    { maxRequests: 1, maxBytes: 128, maxRuntimeMs: 5_000 }, FIRST, async () => undefined, transport,
    async () => undefined,
  );
  assert.equal(result.verified, false);
  assert.equal(result.status, 429);
  assert.equal(result.retry_after_ms, 120_000);
  assert.equal(result.failure_kind, "rate_limited");
});
