import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STRUCTURED_CAREER_ADAPTER_VERSION,
  discoverStructuredCareerSource,
  fetchStructuredCareerSource,
  parseStructuredCareerPage,
} from "../src/lib/structured-career-page";
import type { FetchInput } from "./helpers/fetch-jail";

const NOW = "2026-09-01T00:00:00.000Z";

type Posting = Record<string, unknown>;

const posting = (overrides: Posting = {}): Posting => ({
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Registered Nurse",
  description: "<p>Provide patient care.</p>",
  datePosted: "2026-08-01",
  validThrough: "2026-12-01T00:00:00.000Z",
  hiringOrganization: { "@type": "Organization", name: "Acme Health", sameAs: "https://acme.example" },
  jobLocation: {
    "@type": "Place",
    address: {
      "@type": "PostalAddress",
      addressLocality: "Seattle",
      addressRegion: "WA",
      addressCountry: "US",
    },
  },
  identifier: { "@type": "PropertyValue", value: "REQ-1001" },
  employmentType: "FULL_TIME",
  baseSalary: { currency: "USD", value: { minValue: 90_000, maxValue: 110_000 } },
  ...overrides,
});

const page = (postings: Posting | Posting[], extra = '<a href="/careers/req-1001/apply">Apply now</a>') =>
  `<html><head><script type="application/ld+json">${JSON.stringify(postings)}</script></head><body>${extra}</body></html>`;

test("the adapter version and JSON-LD extraction are the ported behaviour", () => {
  assert.equal(STRUCTURED_CAREER_ADAPTER_VERSION, "1.0");
  const jobs = parseStructuredCareerPage(page(posting()), "https://acme.example/careers/req-1001", NOW);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], {
    externalId: "REQ-1001",
    title: "Registered Nurse",
    roleFamily: "Other",
    location: "Seattle, WA, US",
    remoteStatus: "See posting",
    employmentType: "FULL_TIME",
    compensation: "USD 90000–110000",
    canonicalUrl: "https://acme.example/careers/req-1001",
    publishedAt: "2026-08-01T00:00:00.000Z",
    description: "Provide patient care.",
    summary: "Provide patient care.",
  });
});

test("JSON-LD graphs and arrays are both searched", () => {
  const graph = `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [{ "@type": "Organization", name: "Acme" }, posting()],
  })}</script>`;
  const html = `<html><head>${graph}</head><body><a href="/apply">Apply now</a></body></html>`;
  assert.equal(parseStructuredCareerPage(html, "https://acme.example/jobs/1", NOW).length, 1);
  const two = parseStructuredCareerPage(
    page([posting(), posting({ identifier: { value: "REQ-1002" }, title: "Data Analyst" })]),
    "https://acme.example/jobs/1",
    NOW
  );
  assert.deepEqual(two.map((job) => job.externalId), ["REQ-1001", "REQ-1002"]);
  assert.deepEqual(two.map((job) => job.roleFamily), ["Other", "Data and research"]);
});

test("invalid JSON-LD is an incomplete payload", () => {
  const html =
    '<html><head><script type="application/ld+json">{ not json }</script></head><body></body></html>';
  assert.throws(
    () => parseStructuredCareerPage(html, "https://acme.example/jobs/1", NOW),
    /structured source returned an incomplete payload: invalid JSON-LD/
  );
});

test("postings must be actionable, same-site, unexpired, and US-eligible", () => {
  const url = "https://acme.example/jobs/1";
  const noApply = page(posting(), "<p>No link here</p>");
  assert.deepEqual(parseStructuredCareerPage(noApply, url, NOW), []);
  const noTitle = page(posting({ title: "  " }));
  assert.deepEqual(parseStructuredCareerPage(noTitle, url, NOW), []);
  const noEmployer = page(posting({ hiringOrganization: { name: "" } }));
  assert.deepEqual(parseStructuredCareerPage(noEmployer, url, NOW), []);
  const expired = page(posting({ validThrough: "2026-08-01T00:00:00.000Z" }));
  assert.deepEqual(parseStructuredCareerPage(expired, url, NOW), []);
  const foreign = page(
    posting({
      jobLocation: { address: { addressCountry: "DE", addressLocality: "Berlin" } },
    })
  );
  assert.deepEqual(parseStructuredCareerPage(foreign, url, NOW), []);
  const foreignEmployer = page(posting({ hiringOrganization: { name: "Acme", sameAs: "https://other.example" } }));
  assert.deepEqual(parseStructuredCareerPage(foreignEmployer, url, NOW), []);
  const offsite = page(posting({ url: "https://other.example/jobs/9" }));
  assert.deepEqual(parseStructuredCareerPage(offsite, url, NOW), []);
});

test("global remote postings pass the US gate and keep their identity", () => {
  const jobs = parseStructuredCareerPage(
    page(posting({ jobLocation: undefined, jobLocationType: "TELECOMMUTE" })),
    "https://acme.example/jobs/remote-1",
    NOW
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].location, "Remote");
  assert.equal(jobs[0].remoteStatus, "Remote");
  assert.equal(jobs[0].externalId, "REQ-1001");
});

test("external ids fall back to requisition text and then the URL slug", () => {
  const noIdentifier = page(posting({ identifier: undefined }));
  const fromReq = parseStructuredCareerPage(noIdentifier, "https://acme.example/jobs/1", NOW);
  assert.equal(fromReq.length, 1);
  assert.equal(fromReq[0].externalId, "1");

  const html = `<html><head><script type="application/ld+json">${JSON.stringify(
    posting({ identifier: undefined })
  )}</script></head><body><p>Req ID: RN-22</p><a href="/careers/apply">Apply now</a></body></html>`;
  const jobs = parseStructuredCareerPage(html, "https://acme.example/careers/rn", NOW);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].externalId, "RN-22");
});

test("the semantic fallback reads h1, requisition, location, and pay", () => {
  const parts = [
    "Req ID: WH-100",
    "Location: Austin, TX |",
    [
      "Full-time position paying $45,000 per year. Join our operations team and keep the",
      "distribution centre moving. You will pick, pack, and ship customer orders while",
      "working alongside a supportive crew. This posting is intentionally long enough to",
      "clear the ported minimum body length so the semantic fallback accepts it.",
    ].join(" "),
  ];
  const html = [
    "<html><body>",
    "<h1>Warehouse Associate</h1>",
    `<p>${parts[0]}</p>`,
    `<p>${parts[1]}</p>`,
    `<p>${parts[2]}</p>`,
    '<a href="/apply/wh-100">Apply now</a>',
    "</body></html>",
  ].join("");
  const description = `${parts.join(" ")} Apply now`;
  const jobs = parseStructuredCareerPage(html, "https://acme.example/careers/wh-100", NOW);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], {
    externalId: "WH-100",
    title: "Warehouse Associate",
    roleFamily: "Other",
    location: "Austin, TX",
    remoteStatus: "See posting",
    employmentType: "Full-time",
    compensation: "$45,000",
    canonicalUrl: "https://acme.example/careers/wh-100",
    publishedAt: null,
    description,
    summary: description.slice(0, 220),
  });
});

test("the semantic fallback refuses thin or non-US pages", () => {
  const thin = '<html><body><h1>Warehouse Associate</h1><p>Req ID: WH-1</p><a href="/apply">Apply now</a></body></html>';
  assert.deepEqual(parseStructuredCareerPage(thin, "https://acme.example/careers/wh-1", NOW), []);
  const foreign = [
    "<h1>Warehouse Associate</h1>",
    "<p>Req ID: WH-100</p>",
    "<p>Location: Munich, DE |</p>",
    "<p>Full-time role. ".repeat(30),
    '<a href="/apply/wh-100">Apply now</a>',
  ].join("");
  assert.deepEqual(parseStructuredCareerPage(`<html><body>${foreign}</body></html>`, "https://acme.example/careers/wh-100", NOW), []);
});

const stubFetch = (
  handler: (url: string) => Response | Promise<Response>
) => {
  const calls: string[] = [];
  const fetcher = (async (input: FetchInput) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    return handler(url);
  }) as typeof fetch;
  return { fetcher, calls };
};

const crawlHandler = (entryUrl: string, entryHtml: string) => (url: string) => {
  if (url.endsWith("/robots.txt")) {
    return new Response("User-agent: *\nAllow: /", { headers: { "content-type": "text/plain" } });
  }
  if (url === entryUrl) {
    return new Response(entryHtml, { headers: { "content-type": "text/html" } });
  }
  return new Response("missing", { status: 404 });
};

test("fetchStructuredCareerSource crawls the entry page and returns jobs", async () => {
  const entryUrl = "https://acme.example/careers";
  const { fetcher, calls } = stubFetch(crawlHandler(entryUrl, page(posting())));
  const result = await fetchStructuredCareerSource(entryUrl, fetcher, NOW);
  assert.equal(result.complete, true);
  assert.deepEqual(result.jobs.map((job) => job.externalId), ["REQ-1001"]);
  assert.equal(calls[0], "https://acme.example/robots.txt");
  assert.ok(calls.includes(entryUrl));
});

test("a missing required entry page is an incomplete payload", async () => {
  const entryUrl = "https://acme.example/careers";
  const { fetcher } = stubFetch(crawlHandler("https://acme.example/other", page(posting())));
  await assert.rejects(
    fetchStructuredCareerSource(entryUrl, fetcher, NOW),
    /structured source returned an incomplete payload: required page 404/
  );
});

test("crawl options bound pages and depth while discovery can return null", async () => {
  const entryUrl = "https://acme.example/careers";
  const { fetcher } = stubFetch(crawlHandler(entryUrl, page(posting())));
  const discovered = await discoverStructuredCareerSource(entryUrl, fetcher, NOW);
  assert.deepEqual(discovered, {
    provider: "structured",
    boardId: entryUrl,
    careersUrl: entryUrl,
  });
  // The seed queue is drained by default; a smaller page budget leaves seeds
  // unvisited, which the ported crawl reports as an incomplete payload.
  await assert.rejects(
    discoverStructuredCareerSource(entryUrl, fetcher, NOW, { maxPages: 1 }),
    /structured source returned an incomplete payload: crawl limit/
  );
  const empty = stubFetch(() => new Response("missing", { status: 404 }));
  assert.equal(await discoverStructuredCareerSource(entryUrl, empty.fetcher, NOW), null);
});

test("non-https structured sources are refused before any request", async () => {
  const { fetcher, calls } = stubFetch(() => new Response("nope"));
  await assert.rejects(
    fetchStructuredCareerSource("http://acme.example/careers", fetcher, NOW),
    /structured source requires HTTPS/
  );
  assert.deepEqual(calls, []);
});
