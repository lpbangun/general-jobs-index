// VAL-MAN-010/011/012 — employer-identity dedupe: multi-source collapse with
// all signals persisted, distinct employers never merged, deterministic
// conflict precedence (most recent source `reviewed_at`, `source_id` tiebreak).
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { dedupeLeads } from "../src/discovery/identity";
import { runDiscoveryCycle } from "../src/discovery/pipeline";
import { persistSignals, readSignals } from "../src/discovery/signals-store";
import { indexSourceReceipts } from "../src/discovery/sources";
import { admitLeads } from "../src/discovery/leads";
import type { DiscoveryLead, SourceReceipt } from "../src/discovery/types";
import { installFetchThrower, type FetchJail } from "../tests/helpers/fetch-jail";
import { createTestDatabase } from "../tests/helpers/d1";
import {
  FIXTURE_CYCLE_AT,
  fixtureCollectors,
  fixtureTransport,
  loadFixtureLeadScenarios,
  loadFixtureSources,
} from "../tests/helpers/discovery";

let jail: FetchJail;
before(() => {
  jail = installFetchThrower();
});
after(() => {
  jail.restore();
});

const sources = () => indexSourceReceipts(loadFixtureSources());

test("three leads, two sources, one employer -> one entry (primary discovery), all signals persisted", async () => {
  const receipts = loadFixtureSources();
  const transport = fixtureTransport(receipts);
  const cycle = await runDiscoveryCycle({
    receipts,
    transport,
    collectedAt: FIXTURE_CYCLE_AT,
    collectors: fixtureCollectors(receipts),
    only: ["fixture-cleared-index", "fixture-sector-directory", "fixture-lca-filings"],
  });
  assert.equal(cycle.rejected.length, 0);
  assert.equal(cycle.leads.length, 4, "2 + 1 + 1 leads admitted");

  const acme = cycle.entries.find((entry) => entry.identity_key === "domain:acme-health.com");
  assert.ok(acme, "the three Acme Health leads collapse into ONE entry");
  assert.equal(cycle.entries.filter((entry) => /acme/i.test(entry.employer)).length, 1);
  assert.equal(acme.signal_count, 3, "ALL signals are persisted on the entry");
  assert.equal(acme.signals.length, 3);
  assert.deepEqual(
    acme.signals.map((signal) => signal.source_id).sort(),
    ["fixture-cleared-index", "fixture-lca-filings", "fixture-sector-directory"],
  );
  assert.equal(
    acme.discovery.kind,
    "cleared_index",
    "primary discovery = the FIRST-CLEARED source (decision #35)",
  );
  assert.equal(acme.primary_source_id, "fixture-cleared-index");
  assert.equal(acme.discovery.evidence_url, "https://job-boards.greenhouse.io/acmehealth/jobs/4001");
  assert.equal(
    acme.identity_source_id,
    "fixture-sector-directory",
    "identity winner = most recent reviewed_at (decision #34)",
  );
  assert.equal(acme.employer, "Acme Health, Inc.");
  assert.ok(
    acme.conflicts.some(
      (conflict) => conflict.field === "employer" && conflict.winner === "Acme Health, Inc.",
    ),
    "the losing name variant is retained as provenance",
  );

  const database = await createTestDatabase();
  try {
    await persistSignals(database.driver, cycle.leads);
    const signals = await readSignals(database.driver);
    assert.equal(signals.length, 4, "every admitted lead is a signal row");
    assert.equal(
      signals.filter((signal) => signal.employer.startsWith("Acme Health")).length,
      3,
      "all three Acme Health signals are persisted (the LCA lead's filing evidence included)",
    );
  } finally {
    await database.dispose();
  }

  // Dedupe re-run is idempotent (same partition, byte-identical output).
  const again = dedupeLeads(cycle.leads, sources());
  assert.deepEqual(again.entries, cycle.entries);
  const doubled = dedupeLeads([...cycle.leads, ...cycle.leads], sources());
  assert.deepEqual(doubled.entries, cycle.entries);
});

test("same multi-tenant host, two employers -> two entries", () => {
  const scenarios = loadFixtureLeadScenarios();
  const admitted = admitLeads(scenarios.distinct_same_host, sources(), {
    collectedAt: FIXTURE_CYCLE_AT,
  });
  assert.equal(admitted.rejected.length, 0);
  const { entries } = dedupeLeads(admitted.leads, sources());
  assert.equal(entries.length, 2, "distinct employers sharing boards.greenhouse.io stay distinct");
  assert.notEqual(entries[0].identity_key, entries[1].identity_key);
  assert.ok(entries.every((entry) => entry.signal_count === 1));
});

test("similar names stay distinct", () => {
  const scenarios = loadFixtureLeadScenarios();
  const admitted = admitLeads(scenarios.similar_names, sources(), { collectedAt: FIXTURE_CYCLE_AT });
  const { entries } = dedupeLeads(admitted.leads, sources());
  assert.equal(entries.length, 2, "name similarity never merges distinct employers");
});

test("conflicting identity resolves to the latest reviewed_at, source_id tiebreak, order-independent", () => {
  const receipts = loadFixtureSources();
  const scenarios = loadFixtureLeadScenarios();
  const index = indexSourceReceipts(receipts);
  const admitted = admitLeads(scenarios.conflicting_identity, index, {
    collectedAt: FIXTURE_CYCLE_AT,
  });
  assert.equal(admitted.rejected.length, 0);

  const canonical = dedupeLeads(admitted.leads, index);
  assert.equal(canonical.entries.length, 1, "same normalized domain => one employer");
  const entry = canonical.entries[0];
  assert.equal(entry.employer, "Beta Health Group", "latest reviewed_at wins (2026-08-10 > 2026-08-01)");
  assert.equal(entry.sector, "retail");
  assert.equal(entry.identity_source_id, "fixture-sector-directory");
  assert.equal(entry.domain, "beta-health.example", "apex/www forms normalize to one domain");
  assert.ok(entry.conflicts.some((conflict) => conflict.field === "sector"));
  assert.ok(entry.conflicts.some((conflict) => conflict.field === "employer"));

  // Ten permutations of the arrival order must produce byte-identical output.
  const permutations = new Set<string>();
  for (let seed = 1; seed <= 10; seed += 1) {
    const shuffled = shuffle(admitted.leads, seed);
    permutations.add(JSON.stringify(dedupeLeads(shuffled, index).entries));
  }
  assert.equal(permutations.size, 1, "10 arrival-order permutations, one canonical result");
  assert.equal([...permutations][0], JSON.stringify(canonical.entries));

  // Tiebreak: identical reviewed_at ⇒ lexicographically smallest source_id wins.
  const tieSources: SourceReceipt[] = [
    {
      source_id: "fixture-zzz-tie",
      kind: "sector_directory",
      url: "https://fixture.example/zzz.json",
      robots_url: "https://fixture.example/robots.txt",
      terms_url: "https://fixture.example/terms",
      access_mode: "public_page",
      reviewed_by: "fixture-reviewer",
      reviewed_at: "2026-08-15T00:00:00Z",
    },
    {
      source_id: "fixture-aaa-tie",
      kind: "cleared_index",
      url: "https://fixture.example/aaa.json",
      robots_url: "https://fixture.example/robots.txt",
      terms_url: "https://fixture.example/terms",
      access_mode: "public_page",
      reviewed_by: "fixture-reviewer",
      reviewed_at: "2026-08-15T00:00:00Z",
    },
  ];
  const tieIndex = indexSourceReceipts([...receipts, ...tieSources]);
  const tieLeads: DiscoveryLead[] = admitLeads(
    [
      {
        source_id: "fixture-zzz-tie",
        employer: "Gamma Works",
        domain: "gamma-works.example",
        sector: "manufacturing",
        evidence_url: "https://fixture.example/tie/gamma-zzz",
      },
      {
        source_id: "fixture-aaa-tie",
        employer: "Gamma Works Ltd",
        domain: "www.gamma-works.example",
        sector: "logistics",
        evidence_url: "https://fixture.example/tie/gamma-aaa",
      },
    ],
    tieIndex,
    { collectedAt: FIXTURE_CYCLE_AT },
  ).leads;
  const tieEntry = dedupeLeads(tieLeads, tieIndex).entries[0];
  assert.equal(tieEntry.employer, "Gamma Works Ltd", "lexicographic source_id tiebreak");
  assert.equal(tieEntry.identity_source_id, "fixture-aaa-tie");
  assert.equal(tieEntry.primary_source_id, "fixture-aaa-tie");
});

/** Deterministic Fisher-Yates shuffle (seeded LCG) — no Math.random in tests. */
function shuffle<T>(input: readonly T[], seed: number): T[] {
  const output = [...input];
  let state = seed * 2654435761;
  for (let index = output.length - 1; index > 0; index -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const swap = state % (index + 1);
    [output[index], output[swap]] = [output[swap], output[index]];
  }
  return output;
}
