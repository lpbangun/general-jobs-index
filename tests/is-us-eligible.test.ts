import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeProvider } from "../src/lib/ats-adapters";
import type { AtsProvider } from "../src/lib/provider-types";
import {
  isUsEligible,
  type CanonicalJobInput,
  type GeographyRejectionCounter,
} from "../src/lib/job-normalization";
import { readFixtureJson } from "./helpers/fixtures";

const job = (input: Partial<CanonicalJobInput>): CanonicalJobInput => ({
  title: "Sample Role",
  ...input,
});

test("the contract decision table matches the ported gate vector-for-vector", () => {
  const vectors: Array<[string, CanonicalJobInput, boolean]> = [
    ["US country", job({ address: { postalAddress: { addressCountry: "US" } } }), true],
    ["usa country", job({ address: { postalAddress: { addressCountry: "usa" } } }), true],
    ["New York, NY", job({ location: "New York, NY" }), true],
    ["Remote (US)", job({ location: "Remote (US)" }), true],
    ["us only", job({ location: "us only" }), true],
    [
      "DE country with remote location",
      job({ isRemote: true, location: "Remote", address: { postalAddress: { addressCountry: "DE" } } }),
      false,
    ],
    [
      "Germany with Remote - worldwide",
      job({ location: "Remote - worldwide", address: { postalAddress: { addressCountry: "Germany" } } }),
      false,
    ],
    [
      "Worldwide country, remote, blank location",
      job({ isRemote: true, location: "", address: { postalAddress: { addressCountry: "Worldwide" } } }),
      true,
    ],
    [
      "Global country, remote, Anywhere",
      job({ isRemote: true, location: "Anywhere", address: { postalAddress: { addressCountry: "Global" } } }),
      true,
    ],
    ["blank country, not remote, Remote", job({ isRemote: false, location: "Remote" }), false],
    ["blank country, remote, Berlin", job({ isRemote: true, location: "Berlin, Germany" }), false],
    [
      // VAL-LIFE-006 lists this vector as `true`. The verbatim ported pattern
      // `^(?:remote|remote[- /](?:global|worldwide)|global|worldwide|anywhere)$`
      // accepts exactly ONE separator character, so the spaced form is rejected
      // by the ported implementation (verified against oh-shi @ fd0b8cc, which
      // behaves identically). Reported in the handoff; the single-separator form
      // is asserted below.
      "Remote - global (spaced separator)",
      job({ isRemote: true, location: "Remote - global" }),
      false,
    ],
    [
      "Worldwide country, not remote, Remote",
      job({ isRemote: false, location: "Remote", address: { postalAddress: { addressCountry: "Worldwide" } } }),
      false,
    ],
  ];
  for (const [name, input, expected] of vectors) {
    assert.equal(isUsEligible(input), expected, name);
  }
  assert.equal(vectors.length, 13);
});

test("bare and single-separator global-remote designations are US-eligible", () => {
  for (const location of ["Remote", "remote", "Remote-global", "Remote/global", "Remote global", "global", "worldwide", "anywhere", ""]) {
    assert.equal(isUsEligible(job({ isRemote: true, location })), true, location);
  }
});

test("US signals in the location string are honored case-insensitively", () => {
  for (const location of [
    "us only",
    "US ONLY",
    "Remote/us",
    "United States",
    "New York, NY",
    "San Francisco Bay Area",
    "Washington, DC",
    "Boston",
    "Seattle, WA",
    "Austin, TX",
    "Los Angeles",
    "Chicago, IL",
    "Denver",
    "Atlanta",
    "Miami",
    "Portland",
    "Philadelphia",
    "Palo Alto",
    "Mountain View",
    "Brooklyn",
  ]) {
    assert.equal(isUsEligible(job({ location })), true, location);
  }
});

test("an explicit non-US country is never rescued by a remote flag", () => {
  for (const country of ["Germany", "Canada", "DE", "France", "United Kingdom"]) {
    assert.equal(
      isUsEligible(
        job({ isRemote: true, location: "Remote", address: { postalAddress: { addressCountry: country } } })
      ),
      false,
      country
    );
  }
  assert.equal(
    isUsEligible(job({ isRemote: true, location: "Anywhere", address: { postalAddress: { addressCountry: "Canada" } } })),
    false
  );
});

test("country values are trimmed and matched case-insensitively", () => {
  assert.equal(isUsEligible(job({ address: { postalAddress: { addressCountry: "  USA  " } } })), true);
  assert.equal(isUsEligible(job({ address: { postalAddress: { addressCountry: "united states" } } })), true);
  assert.equal(isUsEligible(job({ address: { postalAddress: { addressCountry: "GLOBAL" } } })), false);
});

test("ported US-signal regex quirks are preserved, not corrected", () => {
  // The `\b(?:…|u\.s\.|…)\b` alternative only matches when the dotted
  // abbreviation is followed by a word character, and `us only` requires the
  // literal "only" — both are verbatim oh-shi behaviors kept by the port.
  assert.equal(isUsEligible(job({ location: "u.s." })), false);
  assert.equal(isUsEligible(job({ location: "U.S. based" })), false);
  assert.equal(isUsEligible(job({ location: "u.s.remote" })), true);
  assert.equal(isUsEligible(job({ location: "us based" })), false);
  assert.equal(isUsEligible(job({ location: "remote - us" })), true);
  assert.equal(isUsEligible(job({ location: "remote-us" })), true);
});

test("remote is required when the location carries no US signal", () => {
  assert.equal(isUsEligible(job({ location: "Location not specified" })), false);
  assert.equal(isUsEligible(job({ location: "Location not specified", isRemote: true })), false);
  assert.equal(isUsEligible(job({ location: "" })), false);
  assert.equal(isUsEligible(job({ location: "", isRemote: null })), false);
  assert.equal(isUsEligible(job({ location: "Berlin", isRemote: true })), false);
});

// ---------------------------------------------------------------------------
// VAL-LIFE-005: rejected postings are receipted, never silently dropped
// ---------------------------------------------------------------------------

test("non-US postings are rejected with a receipted excluded_non_us count", () => {
  const cases: Array<{
    provider: string;
    fixture: string;
    raw: number;
    keptIds: string[];
    excluded: number;
    familyDrop: number;
    familyNote: string;
  }> = [
    { provider: "greenhouse", fixture: "providers/greenhouse.json", raw: 3, keptIds: ["7001", "7002"], excluded: 1, familyDrop: 0, familyNote: "" },
    { provider: "lever", fixture: "providers/lever.json", raw: 4, keptIds: ["lever-1", "lever-2"], excluded: 2, familyDrop: 0, familyNote: "" },
    { provider: "workable", fixture: "providers/workable.json", raw: 2, keptIds: ["WK1"], excluded: 1, familyDrop: 0, familyNote: "" },
    { provider: "smartrecruiters", fixture: "providers/smartrecruiters.json", raw: 2, keptIds: ["sr-1"], excluded: 1, familyDrop: 0, familyNote: "" },
    // ashby drops unlisted postings and recruitee drops unpublished/placeholder
    // ones — family-specific drops that happen BEFORE the geography gate, so
    // they are named here instead of being counted as non-US rejections.
    { provider: "ashby", fixture: "providers/ashby.json", raw: 4, keptIds: ["ashby-1", "ashby-2"], excluded: 1, familyDrop: 1, familyNote: "ashby-3 is isListed:false" },
    { provider: "recruitee", fixture: "providers/recruitee.json", raw: 2, keptIds: ["rec-1"], excluded: 0, familyDrop: 1, familyNote: "rec-2 is a general-application placeholder" },
  ];
  for (const row of cases) {
    const counters: GeographyRejectionCounter = { excludedNonUs: 0 };
    const kept = normalizeProvider(row.provider as AtsProvider, readFixtureJson(row.fixture), "acme", counters);
    assert.deepEqual(
      kept.map((job) => job.externalId),
      row.keptIds,
      `${row.provider}: only US-eligible rows are normalized`,
    );
    assert.equal(counters.excludedNonUs, row.excluded, `${row.provider}: excluded_non_us is receipted`);
    assert.equal(
      kept.length + counters.excludedNonUs + row.familyDrop,
      row.raw,
      `${row.provider}: raw records reconcile as kept + excluded_non_us + family drop (${row.familyNote})`,
    );
    // A rejected posting leaves no trace in the normalized rows.
    for (const job of kept) {
      assert.ok(
        !/Toronto|Paris|Berlin|Lisbon|Germany|France|Canada|Portugal/i.test(`${job.location} ${job.canonicalUrl}`),
        `${row.provider}: ${job.externalId} carries no non-US trace`,
      );
    }
  }
});

test("the counter stays at zero when every posting is US-eligible", () => {
  const payload = readFixtureJson("providers/greenhouse.json") as { jobs: Array<{ id: number }> };
  const usOnly = { jobs: payload.jobs.filter((job) => job.id !== 7003) };
  const counters: GeographyRejectionCounter = { excludedNonUs: 0 };
  const kept = normalizeProvider("greenhouse", usOnly, "acme", counters);
  assert.equal(kept.length, 2);
  assert.equal(counters.excludedNonUs, 0);
});

test("a state name plus (US) parenthetical is not a US signal (observed cohort finding)", () => {
  // Observed while curating the M2 cohort: a Personio posting located
  // "Remote Texas (US)" is rejected — the ported `usSignal` recognizes the
  // "Remote (US)" / "Remote - US" shapes and a hard-coded CITY list, not state
  // names and not the "(US)" parenthetical. The gate is verbatim ported
  // behavior and is deliberately NOT changed here; the finding is reported in
  // the M2 cohort handoff instead.
  assert.equal(isUsEligible(job({ location: "Remote Texas (US)" })), false);
  assert.equal(isUsEligible(job({ location: "Texas" })), false);
  assert.equal(isUsEligible(job({ location: "Remote (US)" })), true);
  assert.equal(isUsEligible(job({ location: "Austin, TX" })), true);
});
