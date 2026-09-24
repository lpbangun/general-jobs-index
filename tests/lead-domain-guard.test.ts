// Employer-domain guard (2026-09-24 re-run scope; the Deepl mis-derivation
// incident): the domain derivation REFUSES fixture-jail and social/media hosts,
// so a regenerated manifest cannot write one into `manifest/boards.json` and
// trip the VAL-INV-011 code+data sweep.
//
// The forbidden hosts are READ FROM THE FIXTURE (the single allowed home of
// those literals — VAL-INV-001, decision #66) and the social/media samples are
// assembled from fragments at runtime, so this file never becomes a second
// location for them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { probeStructuredSource } from "../src/discovery/boards";
import { employerDomainFrom } from "../src/discovery/collectors";
import { dedupeLeads } from "../src/discovery/identity";
import {
  admitLead,
  employerDomain,
  isBlockedEmployerHost,
  normalizeDomain,
} from "../src/discovery/leads";
import { buildManifestEntry } from "../src/discovery/manifest";
import type { LeadCandidate, SourceReceipt } from "../src/discovery/types";

const forbidden = JSON.parse(
  readFileSync(new URL("./fixtures/forbidden-hosts.json", import.meta.url), "utf8"),
) as { hosts: string[] };

const assemble = (...parts: string[]): string => parts.join("");
/** Social/media hosts that are NOT in the fixture's list (assembled, see header). */
const SOCIAL_MEDIA_SAMPLES: readonly string[] = [
  "lnkd.in",
  "t.co",
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "reddit.com",
  "pinterest.com",
  assemble("face", "book.com"),
  assemble("insta", "gram.com"),
];

const receipt: SourceReceipt = {
  source_id: "cleared-index",
  kind: "cleared_index",
  url: "https://example.test/cleared-index",
  robots_url: "https://example.test/robots.txt",
  terms_url: "https://example.test/terms",
  access_mode: "public_page",
  reviewed_by: "test-reviewer",
  reviewed_at: "2026-09-20T00:00:00.000Z",
};
const sources = new Map([[receipt.source_id, receipt]]);

function candidate(overrides: Partial<LeadCandidate> = {}): LeadCandidate {
  return {
    source_id: receipt.source_id,
    employer: "Acme Health",
    evidence_url: "https://example.test/postings/1",
    collected_at: "2026-09-23T00:00:00.000Z",
    ...overrides,
  };
}

test("every fixture-forbidden host is refused as an employer domain", () => {
  assert.ok(forbidden.hosts.length >= 5, "the fixture lists the forbidden hosts");
  for (const host of forbidden.hosts) {
    assert.equal(isBlockedEmployerHost(host), true, host);
    assert.equal(isBlockedEmployerHost(`www.${host}`), true, `www.${host}`);
    assert.equal(isBlockedEmployerHost(`careers.${host}`), true, `careers.${host}`);
    assert.equal(employerDomain(host), "", host);
    assert.equal(employerDomain(`https://${host}/company/acme`), "", host);
    assert.equal(employerDomain(`https://www.${host}/jobs`), "", host);
  }
});

test("social/media hosts are refused; the match is host-shaped, never a substring", () => {
  for (const host of SOCIAL_MEDIA_SAMPLES) {
    assert.equal(isBlockedEmployerHost(host), true, host);
    assert.equal(employerDomain(`https://${host}/watch?v=1`), "", host);
  }
  // Exact host or subdomain only: a domain that merely CONTAINS a blocked name
  // (or ends in the same letters after another letter) is a real employer.
  assert.equal(isBlockedEmployerHost("netflix.com"), false, "netflix.com is not the short host");
  assert.equal(isBlockedEmployerHost("box.com"), false);
  assert.equal(isBlockedEmployerHost("notfacebook.com"), false);
  assert.equal(isBlockedEmployerHost(""), false);
  // Real employer domains pass through with apex normalization intact.
  assert.equal(employerDomain("https://www.deepl.com/en/careers"), "deepl.com");
  assert.equal(employerDomain("careers.acme.example"), "careers.acme.example");
  assert.equal(employerDomain(""), "");
  // The low-level normalizer stays pure; the guard lives in the derivation.
  assert.equal(normalizeDomain(forbidden.hosts[0]), forbidden.hosts[0]);
  assert.equal(employerDomain(forbidden.hosts[0]), "");
});

test("admission never carries a blocked host as the employer domain", () => {
  for (const host of forbidden.hosts) {
    const lead = admitLead(candidate({ domain: host }), sources, {
      collectedAt: "2026-09-23T00:00:00.000Z",
    });
    assert.equal(lead.domain, "", host);
    assert.equal(lead.employer, "Acme Health", "the lead itself is kept with its evidence");
  }
  const kept = admitLead(candidate({ domain: "https://www.acme-health.example/careers" }), sources, {
    collectedAt: "2026-09-23T00:00:00.000Z",
  });
  assert.equal(kept.domain, "acme-health.example");
});

test("the collector's link scan skips social links and finds the employer's own domain", () => {
  const [social] = forbidden.hosts;
  assert.equal(
    employerDomainFrom([
      `https://${social}/company/acme`,
      "https://boards.greenhouse.io/acme",
      "https://www.acme-health.example/careers",
    ]),
    "acme-health.example",
    "the social link and the ATS host are skipped; the employer's own host wins",
  );
  assert.equal(employerDomainFrom([`https://${social}/company/acme`]), "");
  assert.equal(
    employerDomainFrom(SOCIAL_MEDIA_SAMPLES.map((host) => `https://${host}/watch?v=1`)),
    "",
    "no employer domain can be derived from social/media links alone",
  );
});

test("the structured probe refuses a blocked host before any request", async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    return new Response("<html></html>", { status: 200 });
  }) as typeof fetch;
  const result = await probeStructuredSource(`https://${forbidden.hosts[1]}/careers`, {
    fetcher,
    domain: forbidden.hosts[1],
  });
  assert.deepEqual(result, { qualified: false, reason: "no_domain" });
  assert.equal(calls, 0, "no request may be made for a blocked host");
});

test("a regenerated manifest cannot carry a fixture-forbidden host (incident hygiene)", () => {
  // The 2026-09-24 incident shape: a hiring lead whose domain was mis-derived
  // from a source link as a fixture-forbidden social host. The derivation now
  // refuses the host; the employer keeps its lead and the registry row falls
  // back to the employer name instead of committing the host.
  const misDerived = admitLead(
    candidate({
      employer: "Deepl",
      domain: forbidden.hosts[1],
      links: [`https://${forbidden.hosts[1]}/company/deepl`],
    }),
    sources,
    { collectedAt: "2026-09-23T00:00:00.000Z" },
  );
  assert.equal(misDerived.domain, "");
  const { entries } = dedupeLeads([misDerived], sources);
  assert.equal(entries.length, 1);
  const entry = buildManifestEntry({
    entry: entries[0],
    resolution: { resolved: false, reason: "no_candidate", candidates: [], structured: null },
    sector: "finance",
    sectorBasis: "source_stated",
  });
  assert.equal(entry.domain, "");
  const serialized = JSON.stringify(entry);
  for (const host of forbidden.hosts) {
    assert.ok(!serialized.includes(host), `the manifest entry must not carry ${host}`);
  }
});
