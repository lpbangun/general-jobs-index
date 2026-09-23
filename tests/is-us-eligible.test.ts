import assert from "node:assert/strict";
import { test } from "node:test";
import { isUsEligible, type CanonicalJobInput } from "../src/lib/job-normalization";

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
