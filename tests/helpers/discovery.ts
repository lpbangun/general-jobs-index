// Test-only helper (not a ported file): fixture-driven discovery plumbing.
//
// The fixtures under `fixtures/discovery/` are data only: source receipts, lead
// candidates, and one JSON "page" per fixture source. Tests read them read-only
// and never touch the network — the fixture transport throws
// `unexpected_request` for any URL it was not handed, which is exactly how the
// "gated source is never fetched" assertions work.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createFixtureTransport,
  type DiscoveryTransport,
  type SourceCollector,
} from "../../src/discovery/collectors";
import { parseSourceReceipts } from "../../src/discovery/sources";
import type { LeadCandidate, SourceReceipt } from "../../src/discovery/types";

const discoveryFixtures = new URL("../../fixtures/discovery/", import.meta.url);

export function discoveryFixtureJson<T = unknown>(relativePath: string): T {
  return JSON.parse(
    readFileSync(new URL(relativePath, discoveryFixtures), "utf8"),
  ) as T;
}

export function loadFixtureSources(): SourceReceipt[] {
  return parseSourceReceipts(discoveryFixtureJson("sources.json"));
}

export function loadFixtureLeadScenarios(): Record<string, LeadCandidate[]> {
  return discoveryFixtureJson<Record<string, LeadCandidate[]>>("leads.json");
}

/** Fixture sources whose page exists (whether or not the receipt clears it). */
export const FIXTURE_SOURCE_PAGES: Record<string, string> = {
  "fixture-cleared-index": "pages/cleared-index.json",
  "fixture-sector-directory": "pages/sector-directory.json",
  "fixture-open-dataset": "pages/open-dataset.json",
  "fixture-lca-filings": "pages/lca-filings.json",
  "fixture-public-uncleared": "pages/uncleared.json",
  "fixture-awaiting-permission": "pages/awaiting.json",
  "fixture-manual-import": "pages/manual.json",
  "fixture-late-receipt": "pages/late.json",
};

/** URL → page body, keyed exactly as the fixture receipts declare their URLs. */
export function fixturePages(sources: readonly SourceReceipt[]): Record<string, { body: string }> {
  const pages: Record<string, { body: string }> = {};
  for (const source of sources) {
    const page = FIXTURE_SOURCE_PAGES[source.source_id];
    if (!page) continue;
    pages[source.url] = { body: readFileSync(new URL(page, discoveryFixtures), "utf8") };
  }
  return pages;
}

export function fixtureTransport(sources: readonly SourceReceipt[]): DiscoveryTransport {
  return createFixtureTransport(fixturePages(sources));
}

/** A transport that records nothing and refuses every request. */
export function refusingTransport(): DiscoveryTransport & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    async get(url: string) {
      requests.push(url);
      throw new TypeError(`fixture transport: unexpected_request ${url}`);
    },
  };
}

/** Generic fixture collector: a page of `{rows: LeadCandidate[]}`. */
export const fixtureRowCollector: SourceCollector = async (receipt, transport) => {
  const response = await transport.get(receipt.url);
  if (response.status !== 200) return [];
  const payload = JSON.parse(response.body) as { rows?: LeadCandidate[] };
  return (payload.rows ?? []).map((row) => ({ ...row, source_id: receipt.source_id }));
};

export function fixtureCollectors(
  sources: readonly SourceReceipt[],
): Record<string, SourceCollector> {
  const collectors: Record<string, SourceCollector> = {};
  for (const source of sources) {
    if (FIXTURE_SOURCE_PAGES[source.source_id]) {
      collectors[source.source_id] = fixtureRowCollector;
    }
  }
  return collectors;
}

export const FIXTURE_CYCLE_AT = "2026-09-01T00:00:00Z";
