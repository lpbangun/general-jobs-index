// Offline coverage for the real-source collectors (M2): each collector is fed a
// captured payload SHAPE (fixtures/discovery/providers/*.json) through the
// fixture transport and must produce employer leads with hiring evidence — and
// must refuse to invent leads from a failing response.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  collectArbeitnowJobs,
  collectCambridgeLcaExtract,
  collectHimalayasJobs,
  collectHnWhoIsHiring,
  collectNycJobPostings,
  collectRemoteOkJobs,
  createFixtureTransport,
  employerDomainFrom,
  hnCompanyFromSegment,
  isAtsHost,
  sectorHintFor,
  type SourceCollector,
} from "../src/discovery/collectors";
import { loadSourceReceipts } from "../src/discovery/sources";
import { admitLeads } from "../src/discovery/leads";
import { runDiscoveryCycle } from "../src/discovery/pipeline";
import { indexSourceReceipts } from "../src/discovery/sources";
import { installFetchThrower, type FetchJail } from "../tests/helpers/fetch-jail";
import { discoveryFixtureJson } from "../tests/helpers/discovery";
import { MANIFEST_SECTORS } from "../manifest/schema";
import { SECTOR_TAXONOMY } from "../src/lib/types";

const MANIFEST_SOURCES = new URL("../manifest/sources.json", import.meta.url).pathname;
const receipts = indexSourceReceipts(loadSourceReceipts(MANIFEST_SOURCES));

let jail: FetchJail;
before(() => {
  jail = installFetchThrower();
});
after(() => {
  jail.restore();
});

function providerBody(name: string): string {
  return JSON.stringify(discoveryFixtureJson(`providers/${name}.json`));
}

async function collect(
  sourceId: string,
  collector: SourceCollector,
  pages: Record<string, string>,
  statuses: Record<string, number> = {},
) {
  const receipt = receipts.get(sourceId);
  assert.ok(receipt, `manifest/sources.json must carry ${sourceId}`);
  const transport = createFixtureTransport(
    Object.fromEntries(
      Object.entries(pages).map(([url, body]) => [url, { body, status: statuses[url] ?? 200 }]),
    ),
  );
  return collector(receipt, transport, { collectedAt: "2026-09-23T22:00:00Z" });
}

test("HN collector reads the latest thread's top-level posts into leads", async () => {
  const leads = await collect("hn-who-is-hiring", collectHnWhoIsHiring, {
    "https://hn.algolia.com/api/v1/search_by_date?query=%22Ask%20HN%3A%20Who%20is%20hiring%22&tags=story&hitsPerPage=3":
      providerBody("hn-stories"),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=0":
      providerBody("hn-comments"),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=1":
      JSON.stringify({ hits: [] }),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=2":
      JSON.stringify({ hits: [] }),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=3":
      JSON.stringify({ hits: [] }),
  });
  assert.equal(leads.length, 3, "replies (parent_id != story) are not leads");
  const acme = leads[0];
  assert.equal(acme.employer, "Acme Health");
  assert.equal(acme.evidence_url, "https://news.ycombinator.com/item?id=44991301");
  assert.equal(acme.domain, "acme-health.com");
  assert.ok(acme.links?.includes("https://job-boards.greenhouse.io/acmehealth/jobs/4001"));
  const northwind = leads[1];
  assert.equal(
    northwind.domain,
    "",
    "a lever posting URL is an ATS host — it is never recorded as the employer's domain",
  );
  assert.ok(northwind.links?.some((link) => link.includes("jobs.lever.co/northwindbank")));
  assert.equal(leads[2].sector_hint, "hospitality");
});

test("HN company extraction drops discussion noise and role-only segments", () => {
  assert.equal(hnCompanyFromSegment("Acme Health"), "Acme Health");
  assert.equal(hnCompanyFromSegment("Prophet Town LLC"), "Prophet Town LLC");
  assert.equal(hnCompanyFromSegment("This is \"Who is hiring\"... you're not hiring."), "");
  assert.equal(hnCompanyFromSegment("Apply: https://careers.example/careers/sr-engineer"), "");
  assert.equal(hnCompanyFromSegment("Senior Developer Advocate — North America, Remote"), "");
  assert.equal(hnCompanyFromSegment("- JavaScript (React, Node.js)"), "");
});

test("Himalayas collector retains source credit and the employer's application link", async () => {
  const leads = await collect("himalayas-remote-jobs", collectHimalayasJobs, {
    "https://himalayas.app/jobs/api?limit=20": providerBody("himalayas"),
  });
  assert.equal(leads.length, 2);
  assert.equal(leads[0].employer, "Harborview Medical Center");
  assert.equal(leads[0].evidence_url, "https://himalayas.app/companies/harborview-medical-center/jobs/registered-nurse-telehealth");
  assert.ok(leads[0].links?.includes("https://jobs.ashbyhq.com/harborviewmed/1a2b3c4d"), "employer application link stays available for canonical resolution");
  assert.equal(leads[0].domain, "", "the source's own host is never the employer's domain");
  assert.equal(leads[1].sector_hint, "logistics");
});

test("Arbeitnow collector keeps the employer's own link from the description", async () => {
  const leads = await collect("arbeitnow-job-board", collectArbeitnowJobs, {
    "https://www.arbeitnow.com/api/job-board-api": providerBody("arbeitnow"),
  });
  assert.equal(leads.length, 2);
  assert.equal(leads[0].employer, "Munich Electrification");
  assert.equal(leads[0].sector_hint, "hospitality");
  assert.ok(leads[0].links?.includes("https://jobs.example-munich.example/kitchen-helper"));
  assert.equal(leads[0].domain, "jobs.example-munich.example");
  assert.equal(leads[1].sector_hint, "manufacturing");
});

test("Remote OK collector carries the apply (ATS) link and skips the terms row", async () => {
  const leads = await collect("remoteok-api", collectRemoteOkJobs, {
    "https://remoteok.com/api": providerBody("remoteok"),
  });
  assert.equal(leads.length, 2, "the leading legal notice is not a job row");
  assert.equal(leads[0].employer, "Cedar Freight Co");
  assert.equal(leads[0].evidence_url, "https://remoteok.com/remote-jobs/1130001");
  assert.ok(leads[0].links?.includes("https://apply.workable.com/cedarfreight/j/AB12CD34EF/"));
  assert.equal(leads[0].domain, "", "an ATS host is never mistaken for the employer's domain");
});

test("NYC Open Data collector maps agencies to sectors and posting records", async () => {
  const leads = await collect("nyc-jobs-postings", collectNycJobPostings, {
    "https://data.cityofnewyork.us/resource/kpav-sd4t.json?$limit=200&$order=posting_updated%20DESC":
      providerBody("nyc-postings"),
  });
  assert.equal(leads.length, 3);
  assert.equal(leads[0].sector, "healthcare");
  assert.equal(leads[1].sector, "education");
  assert.equal(leads[2].sector, "logistics");
  assert.equal(leads[0].domain, "nyc.gov");
  assert.equal(
    leads[0].evidence_url,
    "https://data.cityofnewyork.us/resource/kpav-sd4t.json?job_id=791249",
  );
});

test("the employer-anonymous OFLC extract yields no employer leads (by data shape)", async () => {
  const leads = await collect("cambridge-lca-perm-open-data", collectCambridgeLcaExtract, {
    "https://data.cambridgema.gov/resource/fmbp-nphb.json?$limit=100": JSON.stringify([
      { fy: "2025", program: "LCA", naics_sector: "Health Care and Social Assistance" },
    ]),
  });
  assert.deepEqual(leads, [], "no employer name in the row ⇒ no employer lead (never invented)");
});

test("a failing source response yields zero leads instead of a fabricated one", async () => {
  await assert.rejects(
    () =>
      collect(
        "remoteok-api",
        collectRemoteOkJobs,
        { "https://remoteok.com/api": "{\"error\":\"rate limited\"}" },
        { "https://remoteok.com/api": 429 },
      ),
    /Source responded 429/,
  );

  // …and the pipeline isolates the failure: the cycle records it and continues.
  const receipt = receipts.get("remoteok-api");
  assert.ok(receipt);
  const transport = createFixtureTransport({
    "https://remoteok.com/api": { status: 429, body: "{\"error\":\"rate limited\"}" },
  });
  const cycle = await runDiscoveryCycle({
    receipts: [receipt],
    transport,
    collectedAt: "2026-09-23T22:00:00Z",
  });
  assert.equal(cycle.leads.length, 0);
  assert.match(cycle.outcomes[0].error ?? "", /Source responded 429/);
  assert.equal(cycle.outcomes[0].fetched, true, "the attempt is recorded, never hidden");
});

test("every collector lead passes admission (no domain-only or evidence-less rows)", async () => {
  const hn = await collect("hn-who-is-hiring", collectHnWhoIsHiring, {
    "https://hn.algolia.com/api/v1/search_by_date?query=%22Ask%20HN%3A%20Who%20is%20hiring%22&tags=story&hitsPerPage=3":
      providerBody("hn-stories"),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=0":
      providerBody("hn-comments"),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=1":
      JSON.stringify({ hits: [] }),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=2":
      JSON.stringify({ hits: [] }),
    "https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=3":
      JSON.stringify({ hits: [] }),
  });
  const admitted = admitLeads(hn, receipts, { collectedAt: "2026-09-23T22:00:00Z" });
  assert.equal(admitted.rejected.length, 0);
  assert.equal(admitted.leads.length, hn.length);
});

test("employer manifest sectors stay separate from the 20-value job-row taxonomy", () => {
  assert.equal(MANIFEST_SECTORS.length, 7);
  assert.equal((MANIFEST_SECTORS as readonly string[]).includes("Artificial Intelligence"), false);
  assert.ok(SECTOR_TAXONOMY.includes("Artificial Intelligence"));
  assert.equal(sectorHintFor("Artificial Intelligence employer"), "",
    "an unsupported employer industry is not coerced into a legacy manifest bucket");
});

test("host helpers behave (ATS hosts are not employer domains; hints are advisory)", () => {
  assert.equal(isAtsHost("https://boards.greenhouse.io/acme"), true);
  assert.equal(isAtsHost("https://grnh.se/abc123"), true, "greenhouse's shortener is a board host");
  assert.equal(isAtsHost("https://acme.teamtailor.com/jobs"), true, "other hosted boards are not employer domains");
  assert.equal(isAtsHost("https://acme.com/careers"), false);
  assert.equal(employerDomainFrom(["https://boards.greenhouse.io/acme", "https://acme.com/jobs"]), "acme.com");
  assert.equal(employerDomainFrom(["https://boards.greenhouse.io/acme"]), "");
  assert.equal(
    employerDomainFrom(
      ["https://www.arbeitnow.com/jobs/x", "https://arbeitnow.co.uk/jobs/x", "https://acme.example/jobs/x"],
      ["arbeitnow"],
    ),
    "acme.example",
    "source brand hosts (including sibling TLDs) are never the employer's domain",
  );
  assert.equal(sectorHintFor("Harborview Medical Center"), "healthcare");
  assert.equal(sectorHintFor("Cedar Freight Co", "Forklift Operator"), "logistics");
  assert.equal(sectorHintFor("Riverside Resort Group", "Front Desk Supervisor"), "hospitality");
  assert.equal(sectorHintFor("Acme Widgets"), "");
});
