import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeNormalizedJobs, normalizeAshby, type NormalizedJob } from "../src/lib/ats-adapters";

const job = (overrides: Partial<NormalizedJob> = {}): NormalizedJob => ({
  externalId: "job-1",
  title: "Registered Nurse",
  roleFamily: "Other",
  location: "Seattle, WA",
  remoteStatus: "See posting",
  employmentType: "Full-time",
  compensation: "See posting",
  canonicalUrl: "https://jobs.ashbyhq.com/acme/job-1",
  publishedAt: "2026-08-01T00:00:00.000Z",
  description: "Provide patient care.",
  summary: "Provide patient care.",
  ...overrides,
});

test("identical duplicate external ids collapse first-wins", () => {
  const first = job({ summary: "first" });
  const duplicate = { ...first };
  const unique = dedupeNormalizedJobs([first, duplicate]);
  assert.equal(unique.length, 1);
  assert.equal(unique[0], first);
});

test("conflicting duplicate external ids throw the ported incomplete-payload error", () => {
  assert.throws(
    () => dedupeNormalizedJobs([job(), job({ title: "Staff Nurse" })]),
    (error: unknown) =>
      error instanceof Error &&
      error.message === "Incomplete payload: conflicting duplicate external id job-1."
  );
});

test("distinct external ids are preserved in payload order", () => {
  const unique = dedupeNormalizedJobs([
    job({ externalId: "b" }),
    job({ externalId: "a" }),
    job({ externalId: "b" }),
  ]);
  assert.deepEqual(unique.map((entry) => entry.externalId), ["b", "a"]);
});

test("normalizers dedupe their own payloads", () => {
  const payload = {
    jobs: [
      {
        id: "ashby-dup",
        title: "Data Analyst",
        location: "Chicago, IL",
        jobUrl: "https://jobs.ashbyhq.com/acme/ashby-dup",
        descriptionPlain: "Analyze hiring data.",
      },
      {
        id: "ashby-dup",
        title: "Data Analyst",
        location: "Chicago, IL",
        jobUrl: "https://jobs.ashbyhq.com/acme/ashby-dup",
        descriptionPlain: "Analyze hiring data.",
      },
    ],
  };
  assert.equal(normalizeAshby(payload).length, 1);

  const conflicting = {
    jobs: [
      { id: "ashby-dup", title: "Data Analyst", location: "Chicago, IL", jobUrl: "https://jobs.ashbyhq.com/acme/ashby-dup" },
      { id: "ashby-dup", title: "Senior Data Analyst", location: "Chicago, IL", jobUrl: "https://jobs.ashbyhq.com/acme/ashby-dup" },
    ],
  };
  assert.throws(
    () => normalizeAshby(conflicting),
    /^Error: Incomplete payload: conflicting duplicate external id ashby-dup\.$/
  );
});
