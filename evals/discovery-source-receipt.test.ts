// VAL-MAN-001/002/003/004/005 — discovery-SOURCE receipts and the collection gate.
//
// Offline: every fixture source's page is a local fixture; the transports either
// serve those fixtures or refuse every request, and the global fetch is jailed.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  collectionGate,
  isCompleteSourceReceipt,
  loadSourceReceipts,
  rereviewSource,
  sourceReceiptGaps,
  retirementReceiptPath,
  writeRetirementReceipt,
} from "../src/discovery/sources";
import { admitLead } from "../src/discovery/leads";
import { runDiscoveryCycle, sourceSectorCoverage } from "../src/discovery/pipeline";
import { runDiscoveryCli } from "../src/discovery/run";
import { MANIFEST_SECTORS } from "../manifest/schema";
import { installFetchThrower, type FetchJail } from "../tests/helpers/fetch-jail";
import {
  FIXTURE_CYCLE_AT,
  fixtureCollectors,
  fixturePages,
  fixtureTransport,
  loadFixtureSources,
  refusingTransport,
} from "../tests/helpers/discovery";

const MANIFEST_SOURCES = new URL("../manifest/sources.json", import.meta.url).pathname;

let jail: FetchJail;
before(() => {
  jail = installFetchThrower();
});
after(() => {
  jail.restore();
});

test("uncleared source collects zero leads (no receipt, page would serve 200)", async () => {
  const all = loadFixtureSources();
  const receipts = all.filter((receipt) => receipt.source_id !== "fixture-public-uncleared");
  const transport = fixtureTransport(all);
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(all),
    only: ["fixture-public-uncleared"],
  });
  assert.equal(cycle.leads.length, 0, "a source with no receipt contributes zero leads");
  assert.equal(cycle.fetches.length, 0, "a source with no receipt is never fetched");
  assert.equal(cycle.entries.length, 0);

  // The same rule at admission: the lead is refused, attributed to its source.
  const pages = fixturePages(all);
  assert.ok(
    pages["https://fixture.example/uncleared.json"],
    "the uncleared source's page exists (HTTP 200) — reachability is not clearance",
  );
  const page = JSON.parse(pages["https://fixture.example/uncleared.json"].body) as {
    rows: Record<string, unknown>[];
  };
  const index = new Map(receipts.map((receipt) => [receipt.source_id, receipt]));
  assert.throws(
    () =>
      admitLead(
        { ...(page.rows[0] as never as Record<string, unknown>), source_id: "fixture-public-uncleared" } as never,
        index,
        { collectedAt: FIXTURE_CYCLE_AT },
      ),
    /no permission receipt for source "fixture-public-uncleared"/,
  );
});

test("public but uncleared source yields zero leads (page serves 200, receipt incomplete)", async () => {
  const receipts = loadFixtureSources();
  const uncleared = receipts.find((receipt) => receipt.source_id === "fixture-public-uncleared");
  assert.ok(uncleared, "the fixture carries the uncleared source");
  assert.deepEqual(sourceReceiptGaps(uncleared).sort(), [
    "reviewed_at",
    "reviewed_by",
    "robots_url",
    "terms_url",
  ]);
  assert.equal(isCompleteSourceReceipt(uncleared), false);

  const transport = fixtureTransport(receipts);
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(receipts),
    only: ["fixture-public-uncleared"],
  });
  assert.equal(cycle.leads.length, 0, "publicly reachable is not cleared (VAL-MAN-002)");
  assert.equal(cycle.fetches.length, 0, "an uncleared source is never fetched");
  const [outcome] = cycle.outcomes;
  assert.equal(outcome.gate, "skip");
  assert.equal(outcome.gate_reason, "incomplete_receipt");
  assert.equal(outcome.fetched, false);
});

test("awaiting_permission source is never fetched", async () => {
  const receipts = loadFixtureSources();
  const transport = refusingTransport();
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(receipts),
    only: ["fixture-awaiting-permission"],
  });
  assert.equal(transport.requests.length, 0, "no request may target a gated source");
  assert.equal(cycle.fetches.length, 0);
  assert.equal(cycle.leads.length, 0, "awaiting_permission contributes no leads");
  assert.equal(cycle.outcomes[0].gate_reason, "awaiting_permission");
  assert.equal(collectionGate(receipts.find((r) => r.source_id === "fixture-awaiting-permission")!).collect, false);
});

test("manual_import source is never auto-fetched", async () => {
  const receipts = loadFixtureSources();
  const transport = refusingTransport();
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(receipts),
    only: ["fixture-manual-import"],
  });
  assert.equal(transport.requests.length, 0);
  assert.equal(cycle.leads.length, 0, "manual_import contributes no leads");
  assert.equal(cycle.outcomes[0].gate_reason, "manual_import");
});

test("cleared public_page source collects leads (positive control)", async () => {
  const receipts = loadFixtureSources();
  const transport = fixtureTransport(receipts);
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(receipts),
    only: ["fixture-cleared-index", "fixture-open-dataset"],
  });
  assert.equal(cycle.leads.length, 3, "two cleared sources yield three leads");
  assert.equal(cycle.fetches.length, 2, "each cleared source is fetched exactly once");
  assert.equal(cycle.rejected.length, 0);
});

test("receipt dated after collection does not clear earlier leads", async () => {
  const receipts = loadFixtureSources();
  const transport = fixtureTransport(receipts);
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(receipts),
    only: ["fixture-late-receipt"],
  });
  assert.equal(cycle.leads.length, 0, "no retroactive clearing (VAL-MAN-004)");
  assert.equal(cycle.rejected.length, 1);
  const [rejection] = cycle.rejected;
  assert.equal(rejection.reason, "receipt_predates_collection");
  assert.equal(rejection.field, "collected_at");
  assert.match(rejection.message, /Late Receipt Retail/);
  assert.match(rejection.message, /predates source receipt reviewed_at/);
});

test("re-review updates reviewed_at/reviewed_by and keeps the prior revision", () => {
  const receipts = loadFixtureSources();
  const before = receipts.find((receipt) => receipt.source_id === "fixture-cleared-index")!;
  const result = rereviewSource(receipts, "fixture-cleared-index", {
    reviewed_by: "second-reviewer",
    reviewed_at: "2026-09-20T00:00:00Z",
    access_mode: "public_page",
    note: "annual re-review; terms unchanged",
  });
  assert.equal(result.receipt.reviewed_by, "second-reviewer");
  assert.equal(result.receipt.reviewed_at, "2026-09-20T00:00:00Z");
  assert.equal(result.collectionStopped, false);
  assert.equal(result.previous.reviewed_by, before.reviewed_by);
  assert.equal(result.previous.reviewed_at, before.reviewed_at);
  assert.deepEqual(result.receipt.review_history, [result.previous]);
  assert.equal(result.receipt.notes, "annual re-review; terms unchanged");
});

test("terms change flips access_mode, retires with a written receipt", () => {
  const receipts = loadFixtureSources();
  const dir = mkdtempSync(join(tmpdir(), "gji-retire-"));
  try {
    const result = rereviewSource(receipts, "fixture-cleared-index", {
      reviewed_by: "second-reviewer",
      reviewed_at: "2026-09-20T00:00:00Z",
      access_mode: "awaiting_permission",
      note: "terms no longer permit automated collection",
    });
    assert.equal(result.collectionStopped, true, "a non-public_page mode stops collection");
    assert.equal(collectionGate(result.receipt).collect, false);

    const path = writeRetirementReceipt(dir, {
      board_id: "acmehealth",
      employer: "Acme Health",
      source_id: "fixture-cleared-index",
      reviewer: "second-reviewer",
      decided_at: "2026-09-20T00:00:00Z",
      reason: "Terms of use no longer permit automated collection.",
      evidence_url: "https://fixture.example/terms",
    });
    assert.equal(path, retirementReceiptPath(dir, "acmehealth", "2026-09-20T00:00:00Z"));
    assert.ok(existsSync(join(dir, "retire-acmehealth-20260920.md")), "receipt file exists");
    const body = readFileSync(path, "utf8");
    assert.match(body, /Acme Health/);
    assert.match(body, /retired/);
    assert.match(body, /second-reviewer/);
    assert.match(body, /no longer permit automated collection/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI re-review path rewrites the receipt file and keeps the prior revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gji-rereview-"));
  const path = join(dir, "sources.json");
  writeFileSync(path, `${JSON.stringify(loadFixtureSources(), null, 2)}\n`);
  try {
    const code = await runDiscoveryCli([
      "--sources",
      path,
      "--rereview",
      "fixture-cleared-index",
      "--reviewer",
      "second-reviewer",
      "--now",
      "2026-09-20T00:00:00Z",
      "--note",
      "annual re-review; terms unchanged",
    ]);
    assert.equal(code, 0);
    const revised = JSON.parse(readFileSync(path, "utf8")) as {
      source_id: string;
      reviewed_by: string | null;
      reviewed_at: string | null;
      access_mode: string | null;
      review_history?: { reviewed_at: string | null }[];
    }[];
    const receipt = revised.find((entry) => entry.source_id === "fixture-cleared-index")!;
    assert.equal(receipt.reviewed_by, "second-reviewer");
    assert.equal(receipt.reviewed_at, "2026-09-20T00:00:00Z");
    assert.equal(receipt.access_mode, "public_page");
    assert.equal(receipt.review_history?.length, 1, "the replaced revision is retained");
    assert.notEqual(receipt.review_history?.[0]?.reviewed_at, receipt.reviewed_at);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every receipt in manifest/sources.json carries the five non-null fields", () => {
  const receipts = loadSourceReceipts(MANIFEST_SOURCES);
  assert.ok(receipts.length >= 8, `expected a real source portfolio, found ${receipts.length}`);
  for (const receipt of receipts) {
    assert.deepEqual(
      sourceReceiptGaps(receipt),
      [],
      `receipt ${receipt.source_id} must be complete (VAL-MAN-001)`,
    );
    assert.ok(receipt.robots_url?.startsWith("https://"), receipt.source_id);
    assert.ok(receipt.terms_url?.startsWith("https://"), receipt.source_id);
    assert.ok(!Number.isNaN(Date.parse(receipt.reviewed_at ?? "")), receipt.source_id);
  }
});

test("the source portfolio covers all seven sectors", () => {
  const receipts = loadSourceReceipts(MANIFEST_SOURCES);
  const coverage = sourceSectorCoverage(receipts);
  for (const sector of MANIFEST_SECTORS) {
    assert.ok(
      (coverage[sector] ?? []).length > 0,
      `sector "${sector}" must be covered by at least one source receipt`,
    );
  }
  assert.ok(Object.keys(coverage).every((sector) => (MANIFEST_SECTORS as readonly string[]).includes(sector)));
});
