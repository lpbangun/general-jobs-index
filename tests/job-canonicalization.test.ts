import assert from "node:assert/strict";
import { test } from "node:test";
import type { NormalizedJob } from "../src/lib/ats-adapters";
import {
  normalizeCanonicalJobUrl,
  selectCanonicalJobMatch,
  type CanonicalJobCandidate,
} from "../src/lib/job-canonicalization";

const job = (overrides: Partial<NormalizedJob> = {}): NormalizedJob => ({
  externalId: "job-1",
  title: "Staff Nurse",
  roleFamily: "Other",
  location: "Seattle, WA",
  remoteStatus: "See posting",
  employmentType: "Full-time",
  compensation: "See posting",
  canonicalUrl: "https://jobs.lever.co/acme/job-1",
  publishedAt: "2026-08-01T00:00:00.000Z",
  description: "Provide patient care in the intensive care unit.",
  summary: "Provide patient care in the intensive care unit.",
  ...overrides,
});

const candidate = (overrides: Partial<CanonicalJobCandidate> = {}): CanonicalJobCandidate => ({
  id: "job-row-1",
  companyId: "company-1",
  provider: "greenhouse",
  sourceId: "gh-acme",
  externalId: "gh-1",
  canonicalUrl: "https://job-boards.greenhouse.io/acme/jobs/gh-1",
  title: "Staff Nurse",
  location: "Seattle, WA",
  employmentType: "Full-time",
  summary: "Provide patient care in the intensive care unit.",
  publishedAt: "2026-08-02T00:00:00.000Z",
  status: "verified_open",
  ...overrides,
});

test("normalizeCanonicalJobUrl strips tracking, ports, fragments, and duplicate slashes", () => {
  assert.equal(
    normalizeCanonicalJobUrl("https://Jobs.Lever.CO:443/acme//job-1/?utm_source=x&gh_src=y&keep=1#frag"),
    "https://jobs.lever.co/acme/job-1?keep=1"
  );
  assert.equal(
    normalizeCanonicalJobUrl("http://Example.com:80/careers/role?ref=abc&b=2&a=1"),
    "http://example.com/careers/role?a=1&b=2"
  );
  assert.equal(normalizeCanonicalJobUrl("not a url"), "not a url");
  assert.equal(normalizeCanonicalJobUrl("  https://example.com/x/  "), "https://example.com/x");
});

test("selectCanonicalJobMatch prefers the stable source identity", () => {
  const match = selectCanonicalJobMatch(
    { companyId: "company-1", provider: "lever", sourceId: "lever-acme" },
    job({ externalId: "lever-1" }),
    [
      candidate({ id: "row-a", provider: "lever", sourceId: "lever-acme", externalId: "lever-1" }),
      candidate({ id: "row-b" }),
    ]
  );
  assert.deepEqual(match, { jobId: "row-a", method: "stable_id", score: 1 });
});

test("selectCanonicalJobMatch falls back to a unique canonical url", () => {
  const match = selectCanonicalJobMatch(
    { companyId: "company-1", provider: "lever", sourceId: "lever-acme" },
    job({ canonicalUrl: "https://jobs.lever.co/acme/job-1?utm_source=email" }),
    [
      candidate({
        id: "row-url",
        canonicalUrl: "https://jobs.lever.co/acme/job-1",
        status: "closed",
      }),
    ]
  );
  assert.deepEqual(match, { jobId: "row-url", method: "canonical_url", score: 1 });
});

test("selectCanonicalJobMatch uses the high-confidence path for cross-source duplicates", () => {
  const match = selectCanonicalJobMatch(
    { companyId: "company-1", provider: "lever", sourceId: "lever-acme" },
    job({ canonicalUrl: "https://jobs.lever.co/acme/job-1", title: "Staff Nurse" }),
    [candidate({ id: "row-gh" })]
  );
  assert.equal(match?.jobId, "row-gh");
  assert.equal(match?.method, "high_confidence");
  assert.ok(match !== null && Math.abs(match.score - 1) < 1e-9, `score ${match?.score}`);
});

test("selectCanonicalJobMatch refuses ambiguous or unverifiable candidates", () => {
  const source = { companyId: "company-1", provider: "lever" as const, sourceId: "lever-acme" };
  // Two equally good cross-source candidates: ambiguity is never guessed.
  assert.equal(
    selectCanonicalJobMatch(source, job(), [candidate({ id: "row-1" }), candidate({ id: "row-2" })]),
    null
  );
  // A different company, a closed row, or a different title cannot match.
  assert.equal(
    selectCanonicalJobMatch(source, job(), [candidate({ id: "row-3", companyId: "company-2" })]),
    null
  );
  assert.equal(
    selectCanonicalJobMatch(source, job(), [candidate({ id: "row-4", status: "closed" })]),
    null
  );
  assert.equal(
    selectCanonicalJobMatch(source, job(), [candidate({ id: "row-5", title: "Staff Nurse II" })]),
    null
  );
  assert.equal(
    selectCanonicalJobMatch(source, job(), [candidate({ id: "row-6", employmentType: "Contract" })]),
    null
  );
  assert.equal(
    selectCanonicalJobMatch(
      source,
      job({ location: "Boston, MA" }),
      [candidate({ id: "row-7", location: "Seattle, WA" })]
    ),
    null
  );
  assert.equal(
    selectCanonicalJobMatch(
      source,
      job({ summary: "Totally unrelated text about finance." }),
      [candidate({ id: "row-8" })]
    ),
    null
  );
  assert.equal(
    selectCanonicalJobMatch(
      source,
      job({ publishedAt: "2024-01-01T00:00:00.000Z" }),
      [candidate({ id: "row-9" })]
    ),
    null
  );
  assert.equal(selectCanonicalJobMatch(source, job(), []), null);
});
