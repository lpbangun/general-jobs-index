import assert from "node:assert/strict";
import test from "node:test";
import {
  createFixtureTransport,
  parseWikidataEmployerEvidence,
  wikidataEmployerRequestUrl,
  WIKIDATA_EMPLOYER_SOURCE_ID,
  type SourceCollector,
} from "../src/discovery/collectors";
import { runDiscoveryCycle } from "../src/discovery/pipeline";
import { collectionGate, loadSourceReceipts, parseSourceReceipts } from "../src/discovery/sources";
import { discoveryFixtureJson, refusingTransport } from "./helpers/discovery";
import type { LeadCandidate, SourceReceipt } from "../src/discovery/types";

const WIKIDATA_FIXTURE = discoveryFixtureJson("providers/wikidata-employer-directory.json");
const COLLECTED_AT = "2026-09-01T00:00:00Z";
function wikidataFixtureReceipt(): SourceReceipt {
  const [receipt] = parseSourceReceipts(discoveryFixtureJson("wikidata-source.json"));
  assert.ok(receipt);
  return receipt;
}

test("Wikidata employer-directory parser keeps compact exact-domain evidence and rejects ambiguous or unsafe sites", () => {
  const evidence = parseWikidataEmployerEvidence(WIKIDATA_FIXTURE);
  assert.deepEqual(evidence.map(({ domain }) => domain), ["northfield.example", "marina.example"]);
  assert.equal(evidence[0]?.qid, "Q120001");
  assert.equal(evidence[0]?.entity_url, "https://www.wikidata.org/entity/Q120001");
  assert.equal(evidence[0]?.country_qid, "Q30");
  assert.equal(evidence[0]?.official_website, "https://northfield.example/careers");
  assert.equal(evidence[1]?.country_qid, "Q142");
  assert.throws(() => wikidataEmployerRequestUrl("https://example.test/sparql"), /not_approved/);
});

test("Wikidata remains permission-gated in fixture receipts and cannot fetch while review is incomplete", async () => {
  const fixtureReceipt = wikidataFixtureReceipt();
  assert.equal(collectionGate(fixtureReceipt).collect, false);
  assert.equal(collectionGate(fixtureReceipt).reason, "incomplete_receipt");
  assert.equal(
    loadSourceReceipts("manifest/sources.json").some((source) => source.source_id === WIKIDATA_EMPLOYER_SOURCE_ID),
    false,
    "no production permission receipt or live source approval is added",
  );
  const transport = refusingTransport();
  const result = await runDiscoveryCycle({
    receipts: [fixtureReceipt],
    transport,
    collectedAt: COLLECTED_AT,
  });
  assert.deepEqual(transport.requests, []);
  assert.deepEqual(result.fetches, []);
  assert.equal(result.outcomes[0]?.fetched, false);
  assert.equal(result.leads.length, 0);
});

test("approved fixture-backed Wikidata support enriches a hiring lead but never creates a standalone employer lead", async () => {
  const unreviewed = wikidataFixtureReceipt();
  const directoryReceipt: SourceReceipt = {
    ...unreviewed,
    robots_url: "https://query.wikidata.org/robots.txt",
    terms_url: "https://www.wikidata.org/wiki/Wikidata:Terms_of_Use",
    access_mode: "public_page",
    reviewed_by: "test-only synthetic receipt",
    reviewed_at: "2026-08-31T00:00:00Z",
  };
  const hiringReceipt: SourceReceipt = {
    source_id: "fixture-hiring-index",
    kind: "cleared_index",
    url: "https://jobs.fixture.example/openings.json",
    robots_url: "https://jobs.fixture.example/robots.txt",
    terms_url: "https://jobs.fixture.example/terms",
    access_mode: "public_page",
    reviewed_by: "fixture-reviewer",
    reviewed_at: "2026-08-01T00:00:00Z",
  };
  const lead: LeadCandidate = {
    source_id: hiringReceipt.source_id,
    employer: "Northfield Medical",
    domain: "northfield.example",
    sector: "healthcare",
    links: ["https://northfield.example/careers"],
    evidence_url: "https://jobs.northfield.example/roles/rn-1",
    collected_at: COLLECTED_AT,
  };
  const queryUrl = wikidataEmployerRequestUrl(directoryReceipt.url);
  const transport = createFixtureTransport({
    [queryUrl]: { body: JSON.stringify(WIKIDATA_FIXTURE) },
  });
  const hiringCollector: SourceCollector = async () => [lead];
  const result = await runDiscoveryCycle({
    receipts: [hiringReceipt, directoryReceipt],
    transport,
    collectedAt: COLLECTED_AT,
    collectors: { [hiringReceipt.source_id]: hiringCollector },
  });
  assert.equal(transport.requests.length, 1);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0]?.source_id, hiringReceipt.source_id);
  assert.deepEqual(result.leads[0]?.payload?.wikidata_employer_support, {
    source_id: WIKIDATA_EMPLOYER_SOURCE_ID,
    qid: "Q120001",
    entity_url: "https://www.wikidata.org/entity/Q120001",
    official_website: "https://northfield.example/careers",
    exact_domain_match: true,
    country_qid: "Q30",
  });
  assert.equal(result.supporting_evidence?.[0]?.matched_leads, 1);
  const directoryOutcome = result.outcomes.find((outcome) => outcome.source_id === WIKIDATA_EMPLOYER_SOURCE_ID);
  assert.equal(directoryOutcome?.leads_admitted, 0);
  assert.match(directoryOutcome?.notes ?? "", /supporting evidence only/);
});
