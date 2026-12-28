// Offline scheduler sources are mapped only to checked-in provider fixtures.
// Unexpected source URLs fail closed; --fixtures can never fall through to fetch.
import { readFileSync } from "node:fs";
import type { DiscoveryTransport } from "./collectors";
import type { SourceReceipt } from "./types";

const fixtureDirectory = new URL("../../fixtures/discovery/providers/", import.meta.url);
const fixtureFiles = {
  remoteok: "remoteok.json",
  himalayas: "himalayas.json",
  arbeitnow: "arbeitnow.json",
  hnStories: "hn-stories.json",
  hnComments: "hn-comments.json",
  nyc: "nyc-postings.json",
  cambridge: "cambridge-lca.json",
} as const;

function readFixture(name: keyof typeof fixtureFiles): string {
  return readFileSync(new URL(fixtureFiles[name], fixtureDirectory), "utf8");
}

export function createScheduledFixtureTransport(
  receipts: readonly SourceReceipt[],
): DiscoveryTransport {
  const pages = new Map<string, string>();
  for (const receipt of receipts) {
    if (receipt.source_id === "remoteok-api") pages.set("https://remoteok.com/api", readFixture("remoteok"));
    if (receipt.source_id === "himalayas-remote-jobs") pages.set("https://himalayas.app/jobs/api?limit=100", readFixture("himalayas"));
    if (receipt.source_id === "arbeitnow-job-board") pages.set("https://www.arbeitnow.com/api/job-board-api", readFixture("arbeitnow"));
    if (receipt.source_id === "hn-who-is-hiring") {
      pages.set("https://hn.algolia.com/api/v1/search_by_date?query=%22Ask%20HN%3A%20Who%20is%20hiring%22&tags=story&hitsPerPage=3", readFixture("hnStories"));
      for (let page = 0; page < 4; page += 1) {
        pages.set(`https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_44991234&hitsPerPage=100&page=${page}`, readFixture("hnComments"));
      }
    }
    if (receipt.source_id === "nyc-jobs-postings") {
      pages.set("https://data.cityofnewyork.us/resource/kpav-sd4t.json?$limit=200&$order=posting_updated%20DESC", readFixture("nyc"));
    }
    if (receipt.source_id === "cambridge-lca-perm-open-data") {
      pages.set("https://data.cambridgema.gov/resource/fmbp-nphb.json?$limit=100", readFixture("cambridge"));
    }
  }
  const requests: string[] = [];
  return {
    requests,
    async get(url) {
      requests.push(url);
      const body = pages.get(url);
      if (body === undefined) throw new TypeError(`fixture transport: unexpected_request ${url}`);
      return { status: 200, body };
    },
  };
}
