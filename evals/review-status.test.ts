// VAL-MAN-027/028/030/043 — the review-status lifecycle, exactly as the
// contract's evidence line names the cases:
//
//   * pending → approved ONLY after receipt completion;
//   * approved → retired ONLY with a written receipt, and the retired entry
//     STAYS in the manifest (never silently absent);
//   * a retired board is not ingested (zero fetches, no `board_runs` receipt);
//   * an ENTRY-level re-review updates `reviewed_at`/`reviewed_by`, and a terms
//     change flips `access_mode` and retires with a written receipt.
//
// The transitions are exercised THE WAY THE CONTRACT DOES IT: `node
// manifest/validate.mjs --transition <previous.json> --receipts <dir>` with
// fixture snippets in a temp directory (the repo's own receipt fixtures live
// under `fixtures/manifest/receipts/`; this suite writes its own temp receipts
// so a run never touches the checked-in registry).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { GEOGRAPHY_LABEL } from "../manifest/schema";
import {
  applyReviewRecords,
  type ManifestEntry,
  type ReviewRecord,
} from "../src/discovery/manifest";
import { runIngestCycle } from "../src/ingest/run";
import { createTestDatabase } from "../tests/helpers/d1";
import {
  clockAt,
  createStubFetcher,
  fixtureJsonResponse,
  manifestFixture,
  rows,
} from "../tests/helpers/ingest";

const validatorPath = fileURLToPath(new URL("../manifest/validate.mjs", import.meta.url));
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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTempManifest(name: string, entries: unknown): string {
  const dir = tempDir("gji-review-status-");
  const path = join(dir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`);
  return path;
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

const WRITTEN_RECEIPT = [
  "# Retirement receipt — acme-health",
  "",
  "- **Entry:** Acme Health (`acme-health.test`), provider `greenhouse`, board_id `acme-health`",
  "- **Decision:** retired — the reviewed access mode no longer permits collection;",
  "  the entry stays listed (never silently absent).",
  "- **Date:** 2026-09-24",
  "- **Reviewer:** test-reviewer",
  "- **Evidence:** `https://job-boards.greenhouse.io/acme-health` answered HTTP 403 to",
  "  the index user agent on 2026-09-24; the prior `public_page` receipt was replaced",
  "  with `awaiting_permission` before retirement.",
  "",
].join("\n");

// ---------------------------------------------------------------------------
// VAL-MAN-027: pending → approved ONLY after receipt completion
// ---------------------------------------------------------------------------

test("pending→approved without a complete receipt is refused; with one it is accepted", () => {
  const pending: ManifestEntry = approvedEntry({
    review_status: "pending",
    provider: null,
    board_id: null,
    permission: {
      access_mode: null,
      robots_url: null,
      terms_url: null,
      reviewed_by: null,
      reviewed_at: null,
    },
    careers_url: "https://acme-health.test/careers",
  });
  const previousPath = writeTempManifest("previous", [pending]);

  const incomplete = approvedEntry({
    permission: {
      access_mode: "public_page",
      robots_url: null,
      terms_url: null,
      reviewed_by: null,
      reviewed_at: null,
    },
  });
  const refused = runValidator(writeTempManifest("approved-gap", [incomplete]), [
    "--transition",
    previousPath,
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /pending → approved refused/);
  assert.match(refused.stderr, /permission\.(robots_url|terms_url|reviewed_by|reviewed_at)/);

  const accepted = runValidator(writeTempManifest("approved-ok", [approvedEntry()]), [
    "--transition",
    previousPath,
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
});

// ---------------------------------------------------------------------------
// VAL-MAN-028: approved → retired ONLY with a written receipt; entry stays
// ---------------------------------------------------------------------------

test("approved→retired without a written receipt is refused; with one it is accepted", () => {
  const previousPath = writeTempManifest("previous", [approvedEntry()]);
  const retired = approvedEntry({ review_status: "retired" });

  const refused = runValidator(writeTempManifest("retired-gap", [retired]), [
    "--transition",
    previousPath,
    "--receipts",
    tempDir("gji-no-receipts-"),
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /retired without a written receipt/);
  assert.match(refused.stderr, /retire-acme-health-<YYYYMMDD>\.md/);

  const receiptsDir = tempDir("gji-receipts-");
  writeFileSync(join(receiptsDir, "retire-acme-health-20260924.md"), WRITTEN_RECEIPT);
  const accepted = runValidator(writeTempManifest("retired-ok", [retired]), [
    "--transition",
    previousPath,
    "--receipts",
    receiptsDir,
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  // The entry is still listed (never silently absent), not deleted.
  assert.match(accepted.stdout, /1 retired/);
});

// ---------------------------------------------------------------------------
// VAL-MAN-030: retired boards stop being ingested
// ---------------------------------------------------------------------------

test("retired board is not ingested", async () => {
  const { driver, dispose } = await createTestDatabase();
  try {
    const stub = createStubFetcher([
      {
        match: "boards-api.greenhouse.io/v1/boards/acme-health",
        respond: () => fixtureJsonResponse("providers/greenhouse.json"),
      },
      {
        match: "api.ashbyhq.com/posting-api/job-board/acme-labs",
        respond: () => fixtureJsonResponse("providers/ashby.json"),
      },
      { match: "api.lever.co", respond: () => fixtureJsonResponse("providers/lever.json") },
      { match: "workable.com", respond: () => fixtureJsonResponse("providers/workable.json") },
    ]);
    const execution = await runIngestCycle({
      driver,
      runKey: "ingest:2026-09-24:9",
      manifestEntries: manifestFixture("manifests/mixed-review-status.json"),
      fetcher: stub.fetcher,
      clock: clockAt("2026-09-24T10:00:00.000Z"),
    });
    const summary = execution.summary;
    assert.ok(summary, "the cycle must produce a run summary");

    // Zero fetches for the retired board (and for the pending one).
    assert.equal(stub.countFor("acme-retail"), 0, "the retired board was fetched");
    assert.equal(stub.countFor("acme-logistics"), 0, "the pending board was fetched");
    // The run receipt lists it skipped:not_approved — never silently absent.
    assert.deepEqual(
      summary.skipped_boards.find((board) => board.board_id === "acme-retail"),
      {
        board_id: "acme-retail",
        employer: "Acme Retail",
        review_status: "retired",
        status: "skipped",
        reason: "not_approved",
      },
    );
    // No `board_runs` receipt row for the retired board (decision #25).
    assert.deepEqual(
      await rows(driver, "SELECT board_id FROM board_runs WHERE board_id = ?", ["acme-retail"]),
      [],
    );
    // The entry itself remains listed in the manifest it came from.
    const manifest = manifestFixture("manifests/mixed-review-status.json");
    assert.equal(manifest.filter((entry) => entry.review_status === "retired").length, 1);
    // The registry keeps it visible (enabled=0), so coverage reports it honestly.
    assert.deepEqual(
      await rows(driver, "SELECT enabled, review_status FROM board_sources WHERE board_id = ?", [
        "acme-retail",
      ]),
      [{ enabled: 0, review_status: "retired" }],
    );
  } finally {
    await dispose();
  }
});

// ---------------------------------------------------------------------------
// VAL-MAN-043: entry-level re-review; terms change flips access_mode + retires
// ---------------------------------------------------------------------------

test("entry re-review updates reviewed_at/reviewed_by", () => {
  const entry = approvedEntry({
    permission: {
      access_mode: "public_page",
      robots_url: "https://old.example/robots.txt",
      terms_url: "https://old.example/terms",
      reviewed_by: "first-reviewer",
      reviewed_at: "2026-09-01T00:00:00.000Z",
    },
  });
  const record: ReviewRecord = {
    provider: "greenhouse",
    board_id: "acme-health",
    employer: "Acme Health",
    domain: "acme-health.test",
    sector: "healthcare",
    permission: {
      access_mode: "public_page",
      robots_url: "https://job-boards.greenhouse.io/robots.txt",
      terms_url: "https://www.greenhouse.io/terms",
      reviewed_by: "second-reviewer",
      reviewed_at: "2026-09-24T00:00:00.000Z",
    },
    redistribution: "attribution",
    rate_limit: { max_rps: 0.5, honor_retry_after: true },
    review_status: "approved",
    evidence: ["board payload + robots + terms re-checked on 2026-09-24"],
  };
  const applied = applyReviewRecords([entry], [record]);
  assert.deepEqual(applied.applied, ["board:greenhouse:acme-health"]);
  assert.deepEqual(applied.unmatched, []);
  assert.equal(applied.entries[0].permission.reviewed_by, "second-reviewer");
  assert.equal(applied.entries[0].permission.reviewed_at, "2026-09-24T00:00:00.000Z");
  assert.equal(
    applied.entries[0].permission.robots_url,
    "https://job-boards.greenhouse.io/robots.txt",
    "the re-review's refreshed receipt fields win over the stale ones",
  );
});

test("entry terms change flips access_mode, retires with a written receipt", () => {
  const entry = approvedEntry();
  const termsChanged: ReviewRecord = {
    provider: "greenhouse",
    board_id: "acme-health",
    employer: "Acme Health",
    domain: "acme-health.test",
    sector: "healthcare",
    permission: {
      access_mode: "awaiting_permission",
      robots_url: "https://job-boards.greenhouse.io/robots.txt",
      terms_url: "https://www.greenhouse.io/terms",
      reviewed_by: "second-reviewer",
      reviewed_at: "2026-09-24T00:00:00.000Z",
    },
    redistribution: "attribution",
    rate_limit: { max_rps: 0.5, honor_retry_after: true },
    review_status: "retired",
    evidence: ["terms now require written permission; collection stops"],
  };
  const applied = applyReviewRecords([entry], [termsChanged]);
  assert.equal(applied.entries[0].review_status, "retired");
  assert.equal(applied.entries[0].permission.access_mode, "awaiting_permission");

  const previousPath = writeTempManifest("previous", [entry]);
  const refused = runValidator(writeTempManifest("terms-retired-gap", [applied.entries[0]]), [
    "--transition",
    previousPath,
    "--receipts",
    tempDir("gji-terms-none-"),
  ]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /retired without a written receipt/);

  const receiptsDir = tempDir("gji-terms-receipts-");
  writeFileSync(join(receiptsDir, "retire-acme-health-20260924.md"), WRITTEN_RECEIPT);
  const accepted = runValidator(writeTempManifest("terms-retired-ok", [applied.entries[0]]), [
    "--transition",
    previousPath,
    "--receipts",
    receiptsDir,
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
});
