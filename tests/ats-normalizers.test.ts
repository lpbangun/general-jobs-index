import assert from "node:assert/strict";
import { test } from "node:test";
import {
  normalizeAshby,
  normalizeGreenhouse,
  normalizeLever,
  normalizePersonio,
  normalizeProvider,
  normalizeRecruitee,
  normalizeSmartRecruiters,
  normalizeWorkable,
  type NormalizedJob,
} from "../src/lib/ats-adapters";
import { ROLE_FAMILIES } from "../src/lib/job-normalization";
import { readFixtureJson, readFixtureText } from "./helpers/fixtures";

const ashby = readFixtureJson("providers/ashby.json");
const greenhouse = readFixtureJson("providers/greenhouse.json");
const lever = readFixtureJson("providers/lever.json");
const workable = readFixtureJson("providers/workable.json");
const recruitee = readFixtureJson("providers/recruitee.json");
const smartrecruiters = readFixtureJson("providers/smartrecruiters.json");
const personio = readFixtureText("providers/personio-board.xml");
const PERSONIO_BOARD = "acme.jobs.personio.de";

const byId = (jobs: NormalizedJob[]) => new Map(jobs.map((job) => [job.externalId, job]));

test("every normalizer keeps only US-eligible postings and returns the ported field set", () => {
  const expectedCounts: Array<[string, NormalizedJob[]]> = [
    ["ashby", normalizeAshby(ashby)],
    ["greenhouse", normalizeGreenhouse(greenhouse)],
    ["lever", normalizeLever(lever)],
    ["workable", normalizeWorkable(workable)],
    ["recruitee", normalizeRecruitee(recruitee)],
    ["personio", normalizePersonio(personio, PERSONIO_BOARD)],
    ["smartrecruiters", normalizeSmartRecruiters(smartrecruiters)],
  ];
  const counts = Object.fromEntries(expectedCounts.map(([name, jobs]) => [name, jobs.length]));
  assert.deepEqual(counts, {
    ashby: 2,
    greenhouse: 2,
    lever: 2,
    workable: 1,
    recruitee: 1,
    personio: 2,
    smartrecruiters: 1,
  });
  for (const [name, jobs] of expectedCounts) {
    for (const job of jobs) {
      assert.deepEqual(
        Object.keys(job).sort(),
        [
          "canonicalUrl",
          "compensation",
          "description",
          "employmentType",
          "externalId",
          "location",
          "publishedAt",
          "remoteStatus",
          "roleFamily",
          "summary",
          "title",
        ].sort(),
        `${name}: ported field set`
      );
      assert.ok(ROLE_FAMILIES.includes(job.roleFamily as (typeof ROLE_FAMILIES)[number]));
      assert.ok(job.summary.length > 0);
      assert.ok(job.summary.length <= 220);
      assert.match(job.canonicalUrl, /^https:\/\//);
    }
  }
});

test("ashby normalization: listed roles only, US gate applied, compensation summary kept", () => {
  const jobs = byId(normalizeAshby(ashby));
  assert.deepEqual([...jobs.keys()], ["ashby-1", "ashby-2"]);
  assert.deepEqual(jobs.get("ashby-1"), {
    externalId: "ashby-1",
    title: "Senior Backend Engineer",
    roleFamily: "Engineering",
    location: "New York, NY",
    remoteStatus: "On-site",
    employmentType: "Full-time",
    compensation: "$180K - $220K",
    canonicalUrl: "https://jobs.ashbyhq.com/acme/ashby-1",
    publishedAt: "2026-08-01T00:00:00.000Z",
    description: "Build the ingestion platform. Ship fast.",
    summary: "Build the ingestion platform. Ship fast.",
  });
  assert.deepEqual(jobs.get("ashby-2"), {
    externalId: "ashby-2",
    title: "Registered Nurse",
    roleFamily: "Other",
    location: "Remote (US)",
    remoteStatus: "Remote",
    employmentType: "Full-time",
    compensation: "See posting",
    canonicalUrl: "https://jobs.ashbyhq.com/acme/ashby-2",
    publishedAt: "2026-08-02T00:00:00.000Z",
    description: "Coordinate patient care across clinics.",
    summary: "Coordinate patient care across clinics.",
  });
});

test("greenhouse normalization: location/remote signals, metadata employment type, pay range", () => {
  const jobs = byId(normalizeGreenhouse(greenhouse));
  assert.deepEqual([...jobs.keys()], ["7001", "7002"]);
  assert.deepEqual(jobs.get("7001"), {
    externalId: "7001",
    title: "Staff Site Reliability Engineer",
    roleFamily: "Engineering",
    location: "Austin, TX",
    remoteStatus: "See posting",
    employmentType: "Full-time",
    compensation: "$200,000 - $240,000",
    canonicalUrl: "https://job-boards.greenhouse.io/acme/jobs/7001",
    publishedAt: "2026-08-03T12:00:00.000Z",
    description: "Keep the lights on.",
    summary: "Keep the lights on.",
  });
  assert.equal(jobs.get("7002")?.location, "Remote");
  assert.equal(jobs.get("7002")?.remoteStatus, "Remote");
  assert.equal(jobs.get("7002")?.roleFamily, "Other");
});

test("lever normalization: hostedUrl/applyUrl fallback and remote eligibility forms", () => {
  const jobs = byId(normalizeLever(lever));
  // lever-3 names a foreign country (no remote rescue) and lever-4 uses the
  // spaced "Remote - worldwide" form, which the verbatim bare-remote pattern
  // `^(?:remote|remote[- /](?:global|worldwide)|global|worldwide|anywhere)$`
  // rejects (it accepts exactly one separator character).
  assert.deepEqual([...jobs.keys()], ["lever-1", "lever-2"]);
  assert.deepEqual(jobs.get("lever-1"), {
    externalId: "lever-1",
    title: "Maintenance Technician",
    roleFamily: "Operations",
    location: "Chicago, IL",
    remoteStatus: "on-site",
    employmentType: "Full-time",
    compensation: "See posting",
    canonicalUrl: "https://jobs.lever.co/acme/lever-1",
    publishedAt: new Date(1750000000000).toISOString(),
    description: "Keep production lines running.",
    summary: "Keep production lines running.",
  });
  assert.equal(jobs.get("lever-2")?.canonicalUrl, "https://jobs.lever.co/acme/lever-2/apply");
  assert.equal(jobs.get("lever-2")?.remoteStatus, "Remote");
  assert.equal(jobs.get("lever-2")?.location, "Remote/global");
  assert.equal(jobs.get("lever-2")?.employmentType, "Contract");
});

test("workable normalization: location labels, url passthrough and US filtering", () => {
  const jobs = byId(normalizeWorkable(workable));
  assert.deepEqual([...jobs.keys()], ["WK1"]);
  assert.deepEqual(jobs.get("WK1"), {
    externalId: "WK1",
    title: "Retail Associate",
    roleFamily: "Other",
    location: "Miami, FL, United States",
    remoteStatus: "See posting",
    employmentType: "Full-time",
    compensation: "See posting",
    canonicalUrl: "https://apply.workable.com/acme/j/WK1/",
    publishedAt: "2026-08-05T00:00:00.000Z",
    description: "Front of store, customer service.",
    summary: "Front of store, customer service.",
  });
});

test("recruitee normalization: published offers only, application pools dropped, salary formatted", () => {
  const jobs = byId(normalizeRecruitee(recruitee));
  assert.deepEqual([...jobs.keys()], ["rec-1"]);
  assert.deepEqual(jobs.get("rec-1"), {
    externalId: "rec-1",
    title: "Line Cook",
    roleFamily: "Other",
    location: "Denver, CO, United States",
    remoteStatus: "On-site",
    employmentType: "full_time",
    compensation: "See posting",
    canonicalUrl: "https://acme.recruitee.com/o/line-cook",
    publishedAt: "2026-08-06T00:00:00.000Z",
    description: "Prep food for service. Food safety certification required.",
    summary: "Prep food for service. Food safety certification required.",
  });
  // Unpublished offers are dropped by the normalizer (they also make the whole
  // payload incomplete for the gate — see ats-completeness.test.ts).
  const archived = normalizeRecruitee({
    offers: [
      {
        id: "rec-3",
        title: "Dishwasher",
        status: "archived",
        careers_url: "https://acme.recruitee.com/o/dishwasher",
        careers_apply_url: "https://acme.recruitee.com/o/dishwasher/c/new",
        locations: [{ city: "Denver", country: "United States" }],
        description: "Clean the kitchen.",
      },
    ],
  });
  assert.deepEqual(archived, []);
});

test("recruitee normalization: salary block is rendered when present", () => {
  const payload = {
    offers: [
      {
        id: "rec-salary",
        title: "Sous Chef",
        status: "published",
        careers_url: "https://acme.recruitee.com/o/sous-chef",
        careers_apply_url: "https://acme.recruitee.com/o/sous-chef/c/new",
        locations: [{ city: "Austin", country: "United States" }],
        remote: false,
        on_site: true,
        salary: { min: 60000, max: 75000, currency: "USD" },
        description: "Run the line.",
        requirements: "",
        created_at: "2026-08-06T00:00:00.000Z",
      },
    ],
  };
  const [job] = normalizeRecruitee(payload);
  assert.equal(job.compensation, "USD 60000–75000");
});

test("personio normalization: strict XML, office-driven eligibility, salary period", () => {
  const jobs = byId(normalizePersonio(personio, PERSONIO_BOARD));
  assert.deepEqual([...jobs.keys()], ["1001", "1002"]);
  assert.deepEqual(jobs.get("1001"), {
    externalId: "1001",
    title: "Clinical Nurse Manager",
    roleFamily: "Operations",
    location: "New York, NY",
    remoteStatus: "See posting",
    employmentType: "full-time permanent",
    compensation: "USD 95000–120000 per year",
    canonicalUrl: "https://acme.jobs.personio.de/job/1001?language=en",
    publishedAt: "2026-08-07T00:00:00.000Z",
    description: "Lead a team of nurses across two clinics. RN license plus five years of unit experience.",
    summary: "Lead a team of nurses across two clinics. RN license plus five years of unit experience.",
  });
  assert.equal(jobs.get("1002")?.remoteStatus, "Remote");
  assert.equal(jobs.get("1002")?.compensation, "See posting");
});

test("smartrecruiters normalization: public active postings only, remote/workplace mapping", () => {
  const jobs = byId(normalizeSmartRecruiters(smartrecruiters));
  assert.deepEqual([...jobs.keys()], ["sr-1"]);
  assert.deepEqual(jobs.get("sr-1"), {
    externalId: "sr-1",
    title: "Clinical Nurse Manager",
    roleFamily: "Other",
    location: "Seattle, WA, United States",
    remoteStatus: "On-site",
    employmentType: "Full-time",
    compensation: "See posting",
    canonicalUrl: "https://jobs.smartrecruiters.com/acme/sr-1",
    publishedAt: "2026-08-08T00:00:00.000Z",
    description: "Lead the nursing unit.",
    summary: "Lead the nursing unit.",
  });
});

test("normalizeProvider dispatches by family and yields [] for structured/manual", () => {
  assert.equal(normalizeProvider("ashby", ashby).length, 2);
  assert.equal(normalizeProvider("greenhouse", greenhouse).length, 2);
  assert.equal(normalizeProvider("lever", lever).length, 2);
  assert.equal(normalizeProvider("workable", workable).length, 1);
  assert.equal(normalizeProvider("recruitee", recruitee).length, 1);
  assert.equal(normalizeProvider("personio", personio, PERSONIO_BOARD).length, 2);
  assert.equal(normalizeProvider("smartrecruiters", smartrecruiters).length, 1);
  assert.deepEqual(normalizeProvider("structured", {}), []);
  assert.deepEqual(normalizeProvider("manual", {}), []);
});

test("summaries are truncated at 220 characters of normalized description", () => {
  const long = "a".repeat(400);
  const [job] = normalizeAshby({
    jobs: [
      {
        id: "ashby-long",
        title: "Long Description Role",
        location: "Seattle, WA",
        jobUrl: "https://jobs.ashbyhq.com/acme/ashby-long",
        descriptionPlain: long,
      },
    ],
  });
  assert.equal(job.summary.length, 220);
  assert.equal(job.description.length, 400);
});

test("a posting without a title, id, or https url is not normalized", () => {
  const [job] = normalizeAshby({
    jobs: [
      { id: "ashby-bad-url", title: "No Url", location: "Austin, TX" },
      { title: "No Id", location: "Austin, TX", jobUrl: "https://jobs.ashbyhq.com/acme/x" },
      { id: "ashby-no-title", location: "Austin, TX", jobUrl: "https://jobs.ashbyhq.com/acme/y" },
    ],
  });
  assert.equal(job, undefined);
});
