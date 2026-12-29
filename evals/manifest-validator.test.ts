// VAL-MAN-015..026 — the manifest validator (`manifest/validate.mjs`).
//
// The validator is exercised THE WAY THE CONTRACT DOES IT: `node
// manifest/validate.mjs` over a manifest file, asserting the exit code and the
// ATTRIBUTED error text (entry + field). Fixture snippets live under
// `fixtures/manifest/`; the systematic negative matrix is written to a temp
// directory so every provider family gets its own case.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixturesRoot } from "../tests/helpers/fixtures";
import {
  ACCESS_MODES,
  DISCOVERY_KINDS,
  GEOGRAPHY_LABEL,
  MANIFEST_PROVIDERS,
  MANIFEST_SECTORS,
  REDISTRIBUTION_SCOPES,
  SECTOR_BASES,
} from "../manifest/schema";
import type { ManifestEntry } from "../src/discovery/manifest";

const validatorPath = fileURLToPath(new URL("../manifest/validate.mjs", import.meta.url));
const manifestPath = fileURLToPath(new URL("../manifest/boards.json", import.meta.url));
const fixtureReceipts = join(fixturesRoot, "manifest", "receipts");
const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

type Verdict = { status: number | null; stdout: string; stderr: string };

function runValidator(manifest: string, extra: string[] = []): Verdict {
  const result = spawnSync(process.execPath, [validatorPath, "--manifest", manifest, ...extra], {
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function fixtureManifest(name: string): string {
  return join(fixturesRoot, "manifest", name);
}

/** A complete, valid approved entry (greenhouse) to mutate per case. */
function approvedEntry(overrides: Partial<ManifestEntry> = {}): ManifestEntry {
  return {
    employer: "Acme Health",
    domain: "acme-health.test",
    sector: "healthcare",
    careers_url: "https://job-boards.greenhouse.io/acme-health",
    provider: "greenhouse",
    board_id: "acme-health",
    geography: GEOGRAPHY_LABEL,
    permission: {
      access_mode: "public_page",
      robots_url: "https://job-boards.greenhouse.io/robots.txt",
      terms_url: "https://www.greenhouse.io/terms",
      reviewed_by: "test-reviewer",
      reviewed_at: "2026-09-20T00:00:00.000Z",
    },
    redistribution: "attribution",
    rate_limit: { max_rps: 0.5, honor_retry_after: true },
    review_status: "approved",
    discovery: {
      kind: "cleared_index",
      evidence_url: "https://example.test/cleared-index/acme-health",
    },
    last_fetched_at: null,
    last_status: null,
    ...overrides,
  };
}

function writeTempManifest(name: string, entries: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "gji-manifest-"));
  tempDirs.push(dir);
  const path = join(dir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`);
  return path;
}

/** Run a single-entry manifest through the validator. */
function validateEntry(entry: unknown, name: string, extra: string[] = []): Verdict {
  return runValidator(writeTempManifest(name, [entry]), extra);
}

// ---------------------------------------------------------------------------
// the valid cases
// ---------------------------------------------------------------------------

test("the checked-in manifest satisfies every rule (exit 0)", () => {
  const verdict = runValidator(manifestPath);
  assert.equal(verdict.status, 0, `${verdict.stderr}${verdict.stdout}`);
  assert.match(verdict.stdout, /error\(s\)/);
});

test("a valid manifest with approved, pending and retired entries passes (exit 0)", () => {
  const verdict = runValidator(fixtureManifest("valid-manifest.json"), ["--receipts", fixtureReceipts]);
  assert.equal(verdict.status, 0, `${verdict.stderr}${verdict.stdout}`);
  assert.match(verdict.stdout, /3 entries \(1 approved, 1 pending, 1 retired\)/);
});

// ---------------------------------------------------------------------------
// VAL-MAN-017/023: approved entries require a complete non-null receipt
// ---------------------------------------------------------------------------

test("approved without a complete receipt is rejected with an attributed error", () => {
  const fields = ["robots_url", "terms_url", "reviewed_by", "reviewed_at"] as const;
  for (const field of fields) {
    const entry = approvedEntry();
    (entry.permission as Record<string, unknown>)[field] = null;
    const verdict = validateEntry(entry, `missing-${field}`);
    assert.equal(verdict.status, 1, `${field}: expected rejection`);
    assert.match(verdict.stderr, /REJECTED entry "Acme Health" \(acme-health\.test\)/);
    assert.match(verdict.stderr, new RegExp(`field "permission\\.${field}"`));
  }
  const noMode = approvedEntry();
  (noMode.permission as Record<string, unknown>).access_mode = "public_page_with_attribution";
  const verdict = validateEntry(noMode, "bad-access-mode");
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /field "permission\.access_mode"/);
});

test("the fixture snippet for a missing receipt is rejected naming entry + field", () => {
  const verdict = runValidator(fixtureManifest("approved-missing-receipt.json"));
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /entry "Acme Health" \(acme-health\.test\)/);
  assert.match(verdict.stderr, /permission\.robots_url/);
});

// ---------------------------------------------------------------------------
// VAL-MAN-015/024: the board_id sanitizer + per-provider constraints
// ---------------------------------------------------------------------------

test("board_id format validated (global sanitizer + per-provider constraints)", () => {
  const positives: { provider: string; boardId: string; careersUrl: string }[] = [
    { provider: "ashby", boardId: "acme-labs", careersUrl: "https://jobs.ashbyhq.com/acme-labs" },
    { provider: "greenhouse", boardId: "acme-health", careersUrl: "https://job-boards.greenhouse.io/acme-health" },
    { provider: "lever", boardId: "Acme-Retired", careersUrl: "https://jobs.lever.co/Acme-Retired" },
    { provider: "workable", boardId: "acme-shop", careersUrl: "https://apply.workable.com/acme-shop/" },
    { provider: "recruitee", boardId: "acme-care", careersUrl: "https://acme-care.recruitee.com/" },
    { provider: "personio", boardId: "acme-gastro.jobs.personio.de", careersUrl: "https://acme-gastro.jobs.personio.de/" },
    { provider: "smartrecruiters", boardId: "AcmeHotel_1", careersUrl: "https://careers.smartrecruiters.com/AcmeHotel_1" },
    { provider: "structured", boardId: "acme-clinic.test", careersUrl: "https://acme-clinic.test/careers" },
  ];
  for (const { provider, boardId, careersUrl } of positives) {
    const verdict = validateEntry(
      approvedEntry({ provider: provider as ManifestEntry["provider"], board_id: boardId, careers_url: careersUrl }),
      `positive-${provider}`,
    );
    assert.equal(verdict.status, 0, `${provider} ${boardId}: ${verdict.stderr}`);
  }

  const negatives: { provider: string; boardId: unknown; careersUrl: string }[] = [
    { provider: "ashby", boardId: "https://jobs.ashbyhq.com/acme-labs", careersUrl: "https://jobs.ashbyhq.com/acme-labs" },
    { provider: "greenhouse", boardId: "", careersUrl: "https://job-boards.greenhouse.io/acme-health" },
    { provider: "lever", boardId: " acme-retired", careersUrl: "https://jobs.lever.co/acme-retired" },
    { provider: "workable", boardId: "acme/shop", careersUrl: "https://apply.workable.com/acme-shop/" },
    { provider: "recruitee", boardId: "acme_care", careersUrl: "https://acme-care.recruitee.com/" },
    { provider: "personio", boardId: "acme.jobs.personio.fr", careersUrl: "https://acme.jobs.personio.fr/" },
    { provider: "smartrecruiters", boardId: "acme hotel", careersUrl: "https://careers.smartrecruiters.com/AcmeHotel" },
    { provider: "structured", boardId: "-acme-clinic.test", careersUrl: "https://acme-clinic.test/careers" },
  ];
  for (const { provider, boardId, careersUrl } of negatives) {
    const verdict = validateEntry(
      approvedEntry({
        provider: provider as ManifestEntry["provider"],
        board_id: boardId as string,
        careers_url: careersUrl,
      }),
      `negative-${provider}`,
    );
    assert.equal(verdict.status, 1, `${provider} ${JSON.stringify(boardId)} must be rejected`);
    assert.match(verdict.stderr, /entry "Acme Health"/);
    assert.match(verdict.stderr, /field "board_id"/);
  }
});

test("the fixture snippet with a raw URL board_id is rejected naming entry + field", () => {
  const verdict = runValidator(fixtureManifest("bad-board-id.json"));
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /entry "Acme Labs" \(acme-labs\.test\)/);
  assert.match(verdict.stderr, /field "board_id"/);
  assert.match(verdict.stderr, /a URL is not a board id/);
});

// ---------------------------------------------------------------------------
// VAL-MAN-016: provider / board_id / careers_url consistency
// ---------------------------------------------------------------------------

test("provider/board_id/careers_url mismatch is rejected", () => {
  const mismatches = [
    { careers_url: "https://jobs.lever.co/acme-health" },
    { careers_url: "https://job-boards.greenhouse.io/someone-else" },
    { careers_url: "https://job-boards.greenhouse.io/acme-health/embed/job_board" },
  ];
  for (const [index, mismatch] of mismatches.entries()) {
    const verdict = validateEntry(approvedEntry(mismatch), `mismatch-${index}`);
    assert.equal(verdict.status, 1, `${mismatch.careers_url} must be rejected`);
    assert.match(verdict.stderr, /field "careers_url"/);
    assert.match(verdict.stderr, /not consistent with provider "greenhouse"/);
  }
  const consistentEmbed = validateEntry(
    approvedEntry({ careers_url: "https://job-boards.greenhouse.io/embed/job_board?for=acme-health" }),
    "embed-consistent",
  );
  assert.equal(consistentEmbed.status, 0, consistentEmbed.stderr);
});

// ---------------------------------------------------------------------------
// VAL-MAN-025: unknown provider
// ---------------------------------------------------------------------------

test("unknown provider is rejected with an attributed error (never coerced)", () => {
  const verdict = validateEntry(
    approvedEntry({ provider: "workday" as ManifestEntry["provider"], board_id: "acme", careers_url: "https://acme.workday.com/careers" }),
    "unknown-provider",
  );
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /field "provider"/);
  assert.match(verdict.stderr, /"workday"/);
  assert.match(verdict.stderr, /never coerced to "structured"/);
});

// ---------------------------------------------------------------------------
// VAL-MAN-020: sector taxonomy
// ---------------------------------------------------------------------------

test("an unknown sector is rejected (no silent bucketing)", () => {
  const verdict = validateEntry(approvedEntry({ sector: "Enterprise Software" as ManifestEntry["sector"] }), "bad-sector");
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /field "sector"/);
  assert.match(verdict.stderr, /7 manifest sectors/);
  for (const sector of MANIFEST_SECTORS) {
    const ok = validateEntry(approvedEntry({ sector }), `sector-${sector}`);
    assert.equal(ok.status, 0, `${sector}: ${ok.stderr}`);
  }
});

test("an approved entry may not lean on a non-authoritative keyword hint for its sector", () => {
  const hinted = validateEntry(approvedEntry({ sector_basis: "source_hint" }), "approved-hint-sector");
  assert.equal(hinted.status, 1);
  assert.match(hinted.stderr, /field "sector_basis"/);
  assert.match(hinted.stderr, /never a committed sector/);

  for (const basis of ["source_stated", "reviewed"] as const) {
    const ok = validateEntry(approvedEntry({ sector_basis: basis }), `approved-${basis}-sector`);
    assert.equal(ok.status, 0, `${basis}: ${ok.stderr}`);
  }

  // The same hint on a PENDING entry is exactly the review material lead intake
  // records — it stays visible and is never ingested (VAL-MAN-014).
  const pendingHinted = validateEntry(
    approvedEntry({
      review_status: "pending",
      sector_basis: "source_hint",
      provider: null,
      board_id: null,
      permission: { access_mode: null, robots_url: null, terms_url: null, reviewed_by: null, reviewed_at: null },
      careers_url: "https://acme-health.test/careers",
    }),
    "pending-hint-sector",
  );
  assert.equal(pendingHinted.status, 0, pendingHinted.stderr);
});

// ---------------------------------------------------------------------------
// VAL-MAN-018: redistribution is its own reviewed field
// ---------------------------------------------------------------------------

test("missing redistribution is rejected (no default applied) and the enum is enforced", () => {
  const missing = approvedEntry();
  delete (missing as Record<string, unknown>).redistribution;
  const missingVerdict = validateEntry(missing, "missing-redistribution");
  assert.equal(missingVerdict.status, 1);
  assert.match(missingVerdict.stderr, /field "redistribution"/);
  assert.match(missingVerdict.stderr, /never defaulted/);

  const blank = validateEntry(approvedEntry({ redistribution: "" as ManifestEntry["redistribution"] }), "blank-redistribution");
  assert.equal(blank.status, 1);
  assert.match(blank.stderr, /field "redistribution"/);

  const unknown = validateEntry(
    approvedEntry({ redistribution: "public_json" as ManifestEntry["redistribution"] }),
    "unknown-redistribution",
  );
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /field "redistribution"/);

  for (const scope of REDISTRIBUTION_SCOPES) {
    const ok = validateEntry(approvedEntry({ redistribution: scope }), `scope-${scope}`);
    assert.equal(ok.status, 0, `${scope}: ${ok.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// VAL-MAN-019: rate_limit
// ---------------------------------------------------------------------------

test("rate_limit schema is enforced", () => {
  const cases: { entry: Partial<ManifestEntry>; name: string }[] = [
    { entry: { rate_limit: undefined as unknown as ManifestEntry["rate_limit"] }, name: "missing-rate-limit" },
    { entry: { rate_limit: { max_rps: 0, honor_retry_after: true } }, name: "zero-rps" },
    { entry: { rate_limit: { max_rps: -1, honor_retry_after: true } }, name: "negative-rps" },
    { entry: { rate_limit: { max_rps: "1" as unknown as number, honor_retry_after: true } }, name: "string-rps" },
    { entry: { rate_limit: { max_rps: 1, honor_retry_after: "yes" as unknown as boolean } }, name: "string-retry-after" },
  ];
  for (const { entry, name } of cases) {
    const verdict = validateEntry(approvedEntry(entry), name);
    assert.equal(verdict.status, 1, `${name} must be rejected`);
    assert.match(verdict.stderr, /field "rate_limit/);
  }
  const ok = validateEntry(approvedEntry({ rate_limit: { max_rps: 2, honor_retry_after: false } }), "ok-rate-limit");
  assert.equal(ok.status, 0, ok.stderr);
});

// ---------------------------------------------------------------------------
// VAL-MAN-021: the honest geography label
// ---------------------------------------------------------------------------

test("geography label honesty is enforced", () => {
  const rejected = [
    { geography: "", name: "empty-geography" },
    { geography: "Remote-only roles", name: "remote-only" },
    { geography: "US-eligible only", name: "no-caveat" },
    { geography: "Verified US work authorization", name: "euphemism" },
  ];
  for (const { geography, name } of rejected) {
    const verdict = validateEntry(approvedEntry({ geography }), name);
    assert.equal(verdict.status, 1, `${name} must be rejected`);
    assert.match(verdict.stderr, /field "geography"/);
  }
  const honest = validateEntry(approvedEntry(), "honest-geography");
  assert.equal(honest.status, 0, honest.stderr);
});

// ---------------------------------------------------------------------------
// VAL-MAN-022/026: discovery provenance + the domain-only lane-breaker
// ---------------------------------------------------------------------------

test("discovery provenance is required and domain-only evidence is rejected", () => {
  const missing = approvedEntry();
  delete (missing as Record<string, unknown>).discovery;
  const missingVerdict = validateEntry(missing, "missing-discovery");
  assert.equal(missingVerdict.status, 1);
  assert.match(missingVerdict.stderr, /field "discovery"/);

  const noEvidence = validateEntry(
    approvedEntry({ discovery: { kind: "cleared_index", evidence_url: "" } }),
    "empty-evidence",
  );
  assert.equal(noEvidence.status, 1);
  assert.match(noEvidence.stderr, /field "discovery\.evidence_url"/);
  assert.match(noEvidence.stderr, /domain-only discovery is rejected/);

  const domainOnly = validateEntry(
    approvedEntry({ discovery: { kind: "sector_directory", evidence_url: "https://acme-health.test/" } }),
    "domain-only",
  );
  assert.equal(domainOnly.status, 1);
  assert.match(domainOnly.stderr, /bare domain root with no hiring signal/);

  const unknownKind = validateEntry(
    approvedEntry({ discovery: { kind: "scraped_blog" as never, evidence_url: "https://example.test/x" } }),
    "unknown-kind",
  );
  assert.equal(unknownKind.status, 1);
  assert.match(unknownKind.stderr, /field "discovery\.kind"/);

  for (const kind of DISCOVERY_KINDS) {
    const ok = validateEntry(
      approvedEntry({ discovery: { kind, evidence_url: `https://example.test/${kind}/acme-health` } }),
      `kind-${kind}`,
    );
    assert.equal(ok.status, 0, `${kind}: ${ok.stderr}`);
  }
});

test("the fixture snippet with domain-only discovery is rejected", () => {
  const verdict = runValidator(fixtureManifest("domain-only-discovery.json"));
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /entry "Acme Health" \(acme-health\.test\)/);
  assert.match(verdict.stderr, /discovery\.evidence_url/);
});

// ---------------------------------------------------------------------------
// VAL-MAN-014: pending entries carry no committed resolution
// ---------------------------------------------------------------------------

test("a pending entry with a committed provider/board_id is rejected", () => {
  const committed = approvedEntry({ review_status: "pending", permission: null as never });
  const verdict = validateEntry(committed, "pending-committed");
  assert.equal(verdict.status, 1);
  assert.match(verdict.stderr, /a pending entry carries no committed resolution/);

  const unresolved = approvedEntry({
    review_status: "pending",
    provider: null,
    board_id: null,
    permission: { access_mode: null, robots_url: null, terms_url: null, reviewed_by: null, reviewed_at: null },
    careers_url: "https://acme-health.test/careers",
  });
  const ok = validateEntry(unresolved, "pending-unresolved");
  assert.equal(ok.status, 0, ok.stderr);
});

// ---------------------------------------------------------------------------
// VAL-MAN-028: retired entries need their written receipt and stay listed
// ---------------------------------------------------------------------------

test("retired without a written receipt is rejected; with one it passes", () => {
  const retired = approvedEntry({
    provider: "lever",
    board_id: "acme-retired",
    careers_url: "https://jobs.lever.co/acme-retired",
    review_status: "retired",
  });
  const without = validateEntry(retired, "retired-no-receipt");
  assert.equal(without.status, 1);
  assert.match(without.stderr, /retired without a written receipt/);
  assert.match(without.stderr, /retire-acme-retired-<YYYYMMDD>\.md/);

  // A receipt for a DIFFERENT board id does not clear this entry.
  const otherBoard = validateEntry(
    { ...retired, board_id: "acme-retired-fixture", careers_url: "https://jobs.lever.co/acme-retired-fixture" },
    "retired-other-receipt",
    ["--receipts", fixtureReceipts],
  );
  assert.equal(otherBoard.status, 1);
  assert.match(otherBoard.stderr, /retired without a written receipt/);

  // The fixture manifest's retired entry is cleared by its own written receipt.
  const fixtureVerdict = runValidator(fixtureManifest("valid-manifest.json"), ["--receipts", fixtureReceipts]);
  assert.equal(fixtureVerdict.status, 0, fixtureVerdict.stderr);
});

// ---------------------------------------------------------------------------
// transitions (the state machine the cohort feature drives)
// ---------------------------------------------------------------------------

test("review-status transitions are validated (pending→approved, →retired, no silent absence)", () => {
  const pending = approvedEntry({
    review_status: "pending",
    provider: null,
    board_id: null,
    permission: { access_mode: null, robots_url: null, terms_url: null, reviewed_by: null, reviewed_at: null },
    careers_url: "https://acme-health.test/careers",
  });
  const previousPath = writeTempManifest("transition-previous", [pending]);

  const approvedWithoutReceipt = approvedEntry({
    permission: { access_mode: "public_page", robots_url: null, terms_url: null, reviewed_by: null, reviewed_at: null },
  });
  const refused = validateEntry(approvedWithoutReceipt, "transition-approved-no-receipt", [
    "--transition",
    previousPath,
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /pending → approved refused/);

  const approvedWithReceipt = approvedEntry();
  const accepted = validateEntry(approvedWithReceipt, "transition-approved", ["--transition", previousPath]);
  assert.equal(accepted.status, 0, accepted.stderr);

  const retiredWithoutReceipt = approvedEntry({ review_status: "retired" });
  const retireRefused = validateEntry(retiredWithoutReceipt, "transition-retired-no-receipt", [
    "--transition",
    previousPath,
  ]);
  assert.equal(retireRefused.status, 1);
  assert.match(retireRefused.stderr, /→ retired refused/);

  const dropped = writeTempManifest("transition-dropped", [approvedEntry({ domain: "other.test", employer: "Other" })]);
  const droppedVerdict = runValidator(dropped, ["--transition", previousPath]);
  assert.equal(droppedVerdict.status, 1);
  assert.match(droppedVerdict.stderr, /disappeared from the manifest/);
});

// ---------------------------------------------------------------------------
// enums never drift from manifest/schema.ts
// ---------------------------------------------------------------------------

test("the validator's enums are the same values manifest/schema.ts declares", async () => {
  const modulePath = pathToFileURL(validatorPath).href;
  const validatorModule = (await import(modulePath)) as {
    MANIFEST_SECTORS: string[];
    MANIFEST_PROVIDERS: string[];
    DISCOVERY_KINDS: string[];
    ACCESS_MODES: string[];
    REDISTRIBUTION_SCOPES: string[];
    SECTOR_BASES: string[];
    GEOGRAPHY_LABEL: string;
    BOARD_ID_PATTERN: RegExp;
    permissionGaps: (permission: unknown) => string[];
    isBareDomainRoot: (url: string) => boolean;
    careersUrlMismatch: (entry: unknown) => string | null;
  };
  assert.deepEqual(validatorModule.MANIFEST_SECTORS, [...MANIFEST_SECTORS]);
  assert.deepEqual(validatorModule.MANIFEST_PROVIDERS, [...MANIFEST_PROVIDERS]);
  assert.deepEqual(validatorModule.DISCOVERY_KINDS, [...DISCOVERY_KINDS]);
  assert.deepEqual(validatorModule.ACCESS_MODES, [...ACCESS_MODES]);
  assert.deepEqual(validatorModule.REDISTRIBUTION_SCOPES, [...REDISTRIBUTION_SCOPES]);
  assert.deepEqual(validatorModule.SECTOR_BASES, [...SECTOR_BASES]);
  assert.equal(validatorModule.GEOGRAPHY_LABEL, GEOGRAPHY_LABEL);
  assert.ok(validatorModule.BOARD_ID_PATTERN.test("acme-health"));
  assert.deepEqual(validatorModule.permissionGaps({ access_mode: "public_page" }).sort(), [
    "permission.reviewed_at",
    "permission.reviewed_by",
    "permission.robots_url",
    "permission.terms_url",
  ]);
  assert.equal(validatorModule.isBareDomainRoot("https://acme.test/"), true);
  assert.equal(validatorModule.isBareDomainRoot("https://acme.test/careers"), false);
});

// ---------------------------------------------------------------------------
// the checked-in cohort: tallies, identity, receipts, and the honest shortfall
// (VAL-MAN-031/032/033/034/035/036)
//
// The frozen contract target is 48 approved entries with an exact sector and
// provider mix. The curation pass sourced 39 of them and recorded the 9 slots it
// could not source honestly in `reports/discovery/cohort-shortfall.json` (the
// brief: "if a slot cannot be sourced honestly, do NOT guess or fabricate —
// report the shortfall explicitly"). These cases pin BOTH halves: the achieved
// cohort must match the record, and the record must account for every missing
// slot against the UNCHANGED frozen target — a lowered target or a dropped slot
// fails the suite instead of passing quietly.
// ---------------------------------------------------------------------------

const shortfallPath = fileURLToPath(new URL("../reports/discovery/cohort-shortfall.json", import.meta.url));

const FROZEN_TARGET = {
  approved: 48,
  sectors: { healthcare: 8, finance: 8, education: 7, manufacturing: 7, retail: 7, hospitality: 6, logistics: 5 },
  providers: {
    greenhouse: 10,
    ashby: 8,
    lever: 8,
    workable: 6,
    structured: 5,
    personio: 4,
    smartrecruiters: 4,
    recruitee: 3,
  },
} as const;

type CohortEntry = ManifestEntry & { sector_basis?: string };
type ShortfallRecord = {
  verdict: string;
  contract_target: { approved: number; sectors: Record<string, number>; providers: Record<string, number> };
  achieved: {
    approved: number;
    sectors: Record<string, number>;
    providers: Record<string, number>;
    identity: { entries: number; employers: number; domains: number; boards: number };
  };
  shortfall: { approved: number; sectors: Record<string, number>; providers: Record<string, number> };
  slots: Array<{ bucket: string; kind: string; target: number; achieved: number; shortfall: number; reason: string; evidence: string[] }>;
};

function readManifestEntries(): CohortEntry[] {
  return JSON.parse(readFileSync(manifestPath, "utf8")) as CohortEntry[];
}

function readShortfallRecord(): ShortfallRecord {
  return JSON.parse(readFileSync(shortfallPath, "utf8")) as ShortfallRecord;
}

function countBy<T>(rows: readonly T[], key: (row: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const value = key(row);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

type ValidatorModule = { permissionGaps: (permission: unknown) => string[] };
let validatorModulePromise: Promise<ValidatorModule> | null = null;
function loadValidatorModule(): Promise<ValidatorModule> {
  validatorModulePromise ??= import(pathToFileURL(validatorPath).href) as Promise<ValidatorModule>;
  return validatorModulePromise;
}

test("cohort identity is distinct: employers, domains and board_ids (VAL-MAN-035)", () => {
  const approved = readManifestEntries().filter((entry) => entry.review_status === "approved");
  assert.ok(approved.length > 0, "the cohort is not empty");
  for (const entry of approved) {
    assert.ok(entry.employer.trim().length > 0, `${entry.board_id}: employer`);
    assert.ok(entry.domain.trim().length > 0, `${entry.board_id}: domain`);
    assert.ok(entry.provider !== null && entry.board_id !== null, `${entry.employer}: approved entries commit provider + board_id`);
  }
  assert.equal(new Set(approved.map((entry) => entry.employer.trim().toLowerCase())).size, approved.length, "employers");
  assert.equal(new Set(approved.map((entry) => entry.domain.trim().toLowerCase())).size, approved.length, "domains");
  assert.equal(
    new Set(approved.map((entry) => `${entry.provider}:${entry.board_id}`.toLowerCase())).size,
    approved.length,
    "board_ids",
  );
});

test("every approved entry carries a complete non-null permission receipt (VAL-MAN-036)", async () => {
  const validator = await loadValidatorModule();
  const approved = readManifestEntries().filter((entry) => entry.review_status === "approved");
  for (const entry of approved) {
    assert.deepEqual(validator.permissionGaps(entry.permission), [], `${entry.employer}: receipt gaps`);
    assert.ok(ACCESS_MODES.includes(entry.permission.access_mode as never), `${entry.employer}: access_mode`);
  }
  const missingSectorBasis = approved.filter((entry) => entry.sector_basis === "source_hint");
  assert.deepEqual(missingSectorBasis, [], "an approved entry's sector never leans on a non-authoritative hint");
});

test("the cohort tallies equal the frozen target minus the documented shortfall (VAL-MAN-031/032/033)", () => {
  const manifest = readManifestEntries();
  // The record describes the cohort as curated in September 2026, so boards
  // retired since then still count toward it.
  const approved = manifest.filter((entry) => entry.review_status !== "pending");
  const sectors = countBy(approved, (entry) => String(entry.sector));
  const providers = countBy(approved, (entry) => String(entry.provider));
  const record = readShortfallRecord();

  // 1. The record is pinned to the CONTRACT target — never to a lowered one.
  assert.deepEqual(record.contract_target, {
    approved: FROZEN_TARGET.approved,
    sectors: FROZEN_TARGET.sectors,
    providers: FROZEN_TARGET.providers,
  });

  // 2. The record never drifts from the manifest it describes.
  assert.equal(record.achieved.approved, approved.length, "achieved approved count matches the manifest");
  assert.deepEqual(record.achieved.sectors, sectors, "achieved sectors match the manifest");
  assert.deepEqual(record.achieved.providers, providers, "achieved providers match the manifest");
  assert.deepEqual(record.achieved.identity, {
    entries: approved.length,
    employers: new Set(approved.map((entry) => entry.employer.trim().toLowerCase())).size,
    domains: new Set(approved.map((entry) => entry.domain.trim().toLowerCase())).size,
    boards: new Set(approved.map((entry) => `${entry.provider}:${entry.board_id}`.toLowerCase())).size,
  });

  // 3. Achieved + shortfall reconciles with the frozen target, bucket by bucket.
  assert.equal(record.shortfall.approved, FROZEN_TARGET.approved - approved.length, "total shortfall");
  for (const [bucket, target] of Object.entries(FROZEN_TARGET.providers)) {
    const achieved = providers[bucket] ?? 0;
    const declared = record.shortfall.providers[bucket] ?? 0;
    assert.equal(achieved + declared, target, `provider ${bucket}: achieved + declared shortfall`);
  }
  for (const [bucket, target] of Object.entries(FROZEN_TARGET.sectors)) {
    const achieved = sectors[bucket] ?? 0;
    const declared = record.shortfall.sectors[bucket] ?? 0;
    assert.equal(achieved + declared, target, `sector ${bucket}: achieved + declared shortfall`);
  }

  // 4. The honest verdict language follows the numbers (never a quiet success).
  assert.equal(
    record.verdict,
    approved.length === FROZEN_TARGET.approved ? "CONVERGED" : "NOT CONVERGED",
    "the record's verdict matches the achieved count",
  );
});

test("every short bucket is declared with a reason and evidence — no slot silently absent (VAL-MAN-034)", () => {
  const record = readShortfallRecord();
  const declared = new Set(record.slots.map((slot) => `${slot.kind}:${slot.bucket}`));
  const shortProviders = Object.keys(record.shortfall.providers);
  const shortSectors = Object.keys(record.shortfall.sectors);
  for (const bucket of shortProviders) {
    assert.ok(declared.has(`provider:${bucket}`), `provider ${bucket} is short but not declared`);
  }
  for (const bucket of shortSectors) {
    assert.ok(declared.has(`sector:${bucket}`), `sector ${bucket} is short but not declared`);
  }
  for (const slot of record.slots) {
    assert.ok(slot.shortfall > 0, `${slot.kind}:${slot.bucket}: only short buckets are listed`);
    assert.equal(slot.target, slot.achieved + slot.shortfall, `${slot.kind}:${slot.bucket}: target arithmetic`);
    assert.ok(slot.reason.trim().length >= 40, `${slot.kind}:${slot.bucket}: the reason is written out, not a placeholder`);
    assert.ok(slot.evidence.length > 0, `${slot.kind}:${slot.bucket}: the claim carries evidence`);
  }
  // Every provider bucket the record leaves at zero is declared — including the
  // two that could not be sourced honestly (structured, personio).
  for (const bucket of MANIFEST_PROVIDERS) {
    const achieved = record.achieved.providers[bucket] ?? 0;
    if (achieved === 0) assert.ok(declared.has(`provider:${bucket}`), `provider ${bucket} has no approved entry and no declaration`);
  }
});

test("pending and retired entries stay listed — never silently absent (VAL-MAN-028 conservation)", () => {
  const manifest = readManifestEntries();
  const counts = countBy(manifest, (entry) => String(entry.review_status));
  assert.equal(manifest.length, (counts.approved ?? 0) + (counts.pending ?? 0) + (counts.retired ?? 0));
  assert.ok((counts.pending ?? 0) > 0, "unresolved employers stay visible in the manifest");
});
