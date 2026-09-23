// VAL-MAN-006/007/008/009 — per-lead hiring evidence, the domain-only lane
// breaker, LCA/visa rows as employer leads only, and the promotion guard.
//
// Offline: fixtures only (fetch jailed), miniflare D1 for the persistence legs.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { admitLead, admitLeads } from "../src/discovery/leads";
import { dedupeLeads } from "../src/discovery/identity";
import { promoteSignal, PromotionRefusedError } from "../src/discovery/promotions";
import {
  countJobRowsFedBySignals,
  persistPromotions,
  persistSignals,
  readSignals,
} from "../src/discovery/signals-store";
import { installFetchThrower, type FetchJail } from "../tests/helpers/fetch-jail";
import { createTestDatabase, type TestDatabase } from "../tests/helpers/d1";
import { FIXTURE_CYCLE_AT, loadFixtureLeadScenarios, loadFixtureSources } from "../tests/helpers/discovery";
import { indexSourceReceipts } from "../src/discovery/sources";

let jail: FetchJail;
before(() => {
  jail = installFetchThrower();
});
after(() => {
  jail.restore();
});

const sources = () => indexSourceReceipts(loadFixtureSources());

test("lead without evidence_url is rejected", () => {
  const scenarios = loadFixtureLeadScenarios();
  assert.throws(
    () => admitLead(scenarios.missing_evidence[0], sources(), { collectedAt: FIXTURE_CYCLE_AT }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /No Evidence Co/);
      assert.match(error.message, /no hiring evidence/);
      return true;
    },
  );
});

test("domain-only lead rejected (lane breaker) and never becomes an entry", () => {
  const scenarios = loadFixtureLeadScenarios();
  const candidates = scenarios.domain_only;
  let message = "";
  try {
    admitLead(candidates[0], sources(), { collectedAt: FIXTURE_CYCLE_AT });
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(message, /Domain Only Co/, "the error names the rejected lead");
  assert.match(message, /bare domain root with no hiring signal/);
  assert.match(message, /lane breaker/);

  const admitted = admitLeads(candidates, sources(), { collectedAt: FIXTURE_CYCLE_AT });
  assert.equal(admitted.leads.length, 0, "no lead admitted");
  assert.equal(admitted.rejected[0].reason, "domain_only_evidence");
  assert.equal(admitted.rejected[0].field, "evidence_url");
  const { entries } = dedupeLeads(admitted.leads, sources());
  assert.equal(entries.length, 0, "no manifest entry can be derived from a domain-only lead");
});

test("every admitted lead carries enum-valid evidence (kind + evidence_url)", () => {
  const scenarios = loadFixtureLeadScenarios();
  const admitted = admitLeads(
    [...scenarios.lca_filing, ...scenarios.lca_employer_leads],
    sources(),
    { collectedAt: FIXTURE_CYCLE_AT },
  );
  assert.equal(admitted.rejected.length, 0);
  assert.ok(admitted.leads.length >= 3);
  for (const lead of admitted.leads) {
    assert.ok(
      ["lca_filing", "sector_directory", "open_dataset", "cleared_index", "manual"].includes(lead.kind),
      lead.kind,
    );
    assert.ok(lead.evidence_url.startsWith("https://"), lead.evidence_url);
  }
});

test("LCA filing yields employer leads only — zero job mutations", async () => {
  const database: TestDatabase = await createTestDatabase();
  try {
    const scenarios = loadFixtureLeadScenarios();
    const admitted = admitLeads(scenarios.lca_employer_leads, sources(), {
      collectedAt: FIXTURE_CYCLE_AT,
    });
    assert.equal(admitted.leads.length, 2, "positive control: LCA rows DO produce employer leads");
    const written = await persistSignals(database.driver, admitted.leads);
    assert.equal(written.inserted, 2);

    const signals = await readSignals(database.driver);
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.source_kind === "lca_filing"));
    assert.ok(signals.every((signal) => /oflc/i.test(signal.evidence_url)));

    const jobs = await database.driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs");
    assert.equal(Number(jobs[0].n), 0, "an LCA row never creates a job row (VAL-MAN-008)");
    const fed = await database.driver.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM jobs WHERE evidence_url LIKE '%lca%' OR evidence_url LIKE '%oflc%' OR evidence_url LIKE '%uscis%'",
    );
    assert.equal(Number(fed[0].n), 0);
    assert.equal(await countJobRowsFedBySignals(database.driver), 0);
  } finally {
    await database.dispose();
  }
});

test("no lead is persisted from a source without a complete receipt", async () => {
  const database: TestDatabase = await createTestDatabase();
  try {
    const receipts = loadFixtureSources();
    const cleared = receipts
      .filter((receipt) => receipt.access_mode === "public_page" && receipt.reviewed_at)
      .map((receipt) => receipt.source_id);
    const admitted = admitLeads(loadFixtureLeadScenarios().lca_employer_leads, sources(), {
      collectedAt: FIXTURE_CYCLE_AT,
    });
    await persistSignals(database.driver, admitted.leads);
    const signals = await readSignals(database.driver);
    for (const signal of signals) {
      assert.ok(
        cleared.includes(signal.source_id),
        `signal ${signal.id} traces to a receipt-cleared source (VAL-MAN-002)`,
      );
    }
  } finally {
    await database.dispose();
  }
});

test("promotion without an exact canonical role-URL match is refused", async () => {
  const database: TestDatabase = await createTestDatabase();
  try {
    const scenarios = loadFixtureLeadScenarios();
    const lead = admitLead(scenarios.lca_filing[0], sources(), { collectedAt: FIXTURE_CYCLE_AT });
    assert.equal(lead.links.length, 0, "an LCA filing carries no posting link");

    assert.throws(
      () =>
        promoteSignal({
          lead,
          provider: "greenhouse",
          board_id: "cascademfg",
          canonical_url: "https://job-boards.greenhouse.io/cascademfg/jobs/77",
          decision: "approved",
          decided_at: "2026-09-02T00:00:00Z",
        }),
      (error: unknown) => {
        assert.ok(error instanceof PromotionRefusedError);
        assert.equal(error.reason, "no_exact_canonical_role_url");
        assert.match(error.message, /title\/company alone never promotes/);
        return true;
      },
    );

    // Title/company similarity is not enough even when a DIFFERENT URL exists.
    const withLinks = admitLead(
      { ...scenarios.lca_filing[0], links: ["https://job-boards.greenhouse.io/cascademfg/jobs/78"] },
      sources(),
      { collectedAt: FIXTURE_CYCLE_AT },
    );
    assert.throws(
      () =>
        promoteSignal({
          lead: withLinks,
          provider: "greenhouse",
          board_id: "cascademfg",
          canonical_url: "https://job-boards.greenhouse.io/cascademfg/jobs/77",
          decision: "approved",
          decided_at: "2026-09-02T00:00:00Z",
        }),
      (error: unknown) => error instanceof PromotionRefusedError,
    );

    // The exact match promotes, and the promotion is persisted as its own act.
    const promotion = promoteSignal({
      lead: withLinks,
      provider: "greenhouse",
      board_id: "cascademfg",
      canonical_url: "https://job-boards.greenhouse.io/cascademfg/jobs/78",
      decision: "approved",
      decided_at: "2026-09-02T00:00:00Z",
    });
    await persistSignals(database.driver, [withLinks]);
    const written = await persistPromotions(database.driver, [promotion]);
    assert.equal(written, 1);
    const rows = await database.driver.query<{ board_id: string; signal_id: string }>(
      "SELECT board_id, signal_id FROM promotions",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].board_id, "cascademfg");
    assert.equal(rows[0].signal_id, withLinks.lead_id);

    const jobs = await database.driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs");
    assert.equal(Number(jobs[0].n), 0, "promotion records a transition — it never fabricates a vacancy");
  } finally {
    await database.dispose();
  }
});

test("a lead that carries a real posting link can still be refused for a board-root promotion", () => {
  const scenarios = loadFixtureLeadScenarios();
  const lead = admitLead(
    { ...scenarios.lca_filing[0], links: ["https://job-boards.greenhouse.io/cascademfg"] },
    sources(),
    { collectedAt: FIXTURE_CYCLE_AT },
  );
  assert.throws(
    () =>
      promoteSignal({
        lead,
        provider: "greenhouse",
        board_id: "cascademfg",
        canonical_url: "https://job-boards.greenhouse.io/cascademfg",
        decision: "approved",
        decided_at: "2026-09-02T00:00:00Z",
      }),
    (error: unknown) => {
      assert.ok(error instanceof PromotionRefusedError);
      assert.equal(error.reason, "not_a_role_url");
      return true;
    },
  );
});
