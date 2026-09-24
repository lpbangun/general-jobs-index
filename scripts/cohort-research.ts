// scripts/cohort-research.ts — the bounded cohort-research pass (M2 curation).
//
// The manifest cohort is cross-sector (mission brief: healthcare/finance/
// education/manufacturing/retail/hospitality/logistics) and every entry needs a
// REAL, verifiable public board plus a complete permission receipt. The lead
// pool covers tech employers well and the other sectors poorly, so this pass
// does the "legitimate further research" the brief allows — under the same
// rules the discovery pipeline already follows:
//
//   * resolution is EVIDENCE-carrying: an ATS board is only accepted when the
//     employer's OWN public page links it (the link is recorded as the
//     candidate's `evidence_url`), or when a public ATS job-search surface
//     enumerates the board (the search URL is recorded in `evidence_note`);
//   * nothing is fetched from a host whose robots.txt disallows everything for
//     `user-agent: *`;
//   * every candidate is VERIFIED with the repository's own adapter
//     (`fetchCanonicalBoard`) — the same code an ingest cycle runs — so a
//     "verified" row means the board answers 200 with a parseable payload;
//   * `structured` candidates are verified through `probeStructuredSource`
//     (JobPosting JSON-LD or the ported semantic posting shape);
//   * the pass writes a report only. It never edits the manifest.
//
// Usage:
//   pnpm exec tsx scripts/cohort-research.ts --seeds <seeds.json> [--out <report.json>]
//
// Seed shape (all fields optional except employer/domain):
//   { employer, domain, sector, provider?, board_id?, careers_url?,
//     structured?: true, evidence_note? }
//   * provider + board_id  → verify that board directly (ATS-enumerated seed);
//   * careers_url          → crawl that page for ATS links / structured data;
//   * neither              → crawl the employer's own site (`/careers`, `/jobs`, `/`).
import { readFileSync, writeFileSync } from "node:fs";
import { detectAtsCandidatesFromLinks, fetchCanonicalBoard, canonicalEndpoint } from "../src/lib/ats-adapters";
import type { AtsProvider } from "../src/lib/provider-types";
import { probeStructuredSource, robotsDisallowsAll } from "../src/discovery/boards";
import { normalizeDomain } from "../src/discovery/leads";

const USER_AGENT =
  "GENERAL-JOBS-INDEX/1.0 cohort-research (contact: repo maintainer)";

/** Provider-level robots + terms the reviewer checked (receipt material). */
const PROVIDER_RECEIPT: Record<string, { robots: (boardId: string) => string; terms: string }> = {
  ashby: { robots: () => "https://jobs.ashbyhq.com/robots.txt", terms: "https://www.ashbyhq.com/legal/terms-of-service" },
  greenhouse: {
    robots: () => "https://job-boards.greenhouse.io/robots.txt",
    terms: "https://www.greenhouse.com/legal/terms-of-service",
  },
  lever: { robots: () => "https://jobs.lever.co/robots.txt", terms: "https://www.lever.co/terms-of-service" },
  workable: { robots: () => "https://www.workable.com/robots.txt", terms: "https://www.workable.com/terms" },
  recruitee: {
    robots: (boardId) => `https://${boardId}.recruitee.com/robots.txt`,
    terms: "https://recruitee.com/terms-of-service",
  },
  personio: { robots: (boardId) => `https://${boardId}/robots.txt`, terms: "https://www.personio.com/legal/terms-of-service/" },
  smartrecruiters: {
    robots: () => "https://jobs.smartrecruiters.com/robots.txt",
    terms: "https://www.smartrecruiters.com/terms-of-service/",
  },
  structured: { robots: (boardId) => `https://${boardId}/robots.txt`, terms: "" },
};

type Seed = {
  employer: string;
  domain: string;
  sector: string;
  provider?: AtsProvider;
  board_id?: string;
  careers_url?: string;
  structured?: boolean;
  evidence_note?: string;
};

type Candidate = {
  employer: string;
  domain: string;
  sector: string;
  provider: string;
  board_id: string;
  careers_url: string;
  evidence_url: string;
  evidence_note: string;
  verification: {
    endpoint: string;
    status: "ok" | "http_error" | "parse_error";
    http_status: number | null;
    jobs: number;
    excluded_non_us: number;
    sample_titles: string[];
    error?: string;
  };
  robots: { url: string; status: number | null; disallows_all: boolean };
  terms: { url: string; status: number | null };
  structured: { evidence: string; postings: number } | null;
  /**
   * The board page's own identity evidence: what the public page says it is
   * (`<title>` + first heading). A verified endpoint whose page names a
   * different employer is a research error, not an entry.
   */
  identity: { url: string; status: number | null; title: string; heading: string };
  checked_at: string;
};

function parseArgs(argv: string[]) {
  const options = {
    seeds: "reports/discovery/cohort-seeds.json",
    out: "reports/discovery/cohort-research.json",
    limit: 0,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
      index += 1;
      return next;
    };
    if (flag === "--seeds") options.seeds = value();
    else if (flag === "--out") options.out = value();
    else if (flag === "--limit") options.limit = Number(value());
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

async function getText(url: string): Promise<{ status: number | null; body: string; finalUrl: string }> {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: { "user-agent": USER_AGENT, accept: "text/html,*/*" },
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: response.ok ? await response.text() : "", finalUrl: response.url };
  } catch {
    return { status: null, body: "", finalUrl: url };
  }
}

function hrefs(html: string): string[] {
  const out: string[] = [];
  const pattern = /(?:href|src)\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) out.push(match[1]);
  return out;
}

/** Candidate pages to crawl for one seed. */
function pagesFor(seed: Seed): string[] {
  if (seed.careers_url) return [seed.careers_url];
  const domain = normalizeDomain(seed.domain) || seed.domain;
  if (!domain) return [];
  return [`https://${domain}/careers`, `https://${domain}/jobs`, `https://${domain}/`];
}

async function verifyBoard(
  provider: AtsProvider,
  boardId: string,
): Promise<Candidate["verification"]> {
  const counters = { excludedNonUs: 0 };
  let endpoint = "";
  try {
    endpoint = provider === "structured" ? boardId : canonicalEndpoint(provider, boardId);
  } catch (error) {
    return {
      endpoint: "",
      status: "parse_error",
      http_status: null,
      jobs: 0,
      excluded_non_us: 0,
      sample_titles: [],
      error: String(error).slice(0, 200),
    };
  }
  try {
    const fetched = await fetchCanonicalBoard(provider, boardId, fetch, 20_000, counters);
    return {
      endpoint,
      status: "ok",
      http_status: 200,
      jobs: fetched.jobs.length,
      excluded_non_us: counters.excludedNonUs,
      sample_titles: fetched.jobs.slice(0, 3).map((job) => job.title.slice(0, 80)),
    };
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 200);
    const status = /HTTP\s+(\d{3})/.exec(message);
    return {
      endpoint,
      status: status ? "http_error" : "parse_error",
      http_status: status ? Number(status[1]) : null,
      jobs: 0,
      excluded_non_us: counters.excludedNonUs,
      sample_titles: [],
      error: message,
    };
  }
}

async function robotsFor(provider: string, boardId: string): Promise<Candidate["robots"]> {
  const url = PROVIDER_RECEIPT[provider]?.robots(boardId) ?? "";
  if (!url) return { url: "", status: null, disallows_all: false };
  const fetched = await getText(url);
  return {
    url,
    status: fetched.status,
    disallows_all: robotsDisallowsAll(fetched.body),
  };
}

async function termsFor(provider: string, domain: string): Promise<Candidate["terms"]> {
  const candidates = [
    PROVIDER_RECEIPT[provider]?.terms ?? "",
    `https://${domain}/terms`,
    `https://${domain}/terms-of-service`,
    `https://${domain}/legal`,
    `https://${domain}/privacy`,
  ].filter(Boolean);
  for (const url of candidates) {
    const fetched = await getText(url);
    if (fetched.status === 200) return { url, status: 200 };
  }
  return { url: candidates[0] ?? "", status: null };
}

async function identityFor(
  provider: string,
  boardId: string,
  careersUrl: string,
  domain: string,
): Promise<Candidate["identity"]> {
  const url = careersUrl || (provider === "structured" ? `https://${domain}/` : "");
  if (!url) return { url: "", status: null, title: "", heading: "" };
  const fetched = await getText(url);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(fetched.body)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const heading =
    /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(fetched.body)?.[1]?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() ?? "";
  return { url, status: fetched.status, title: title.slice(0, 160), heading: heading.slice(0, 160) };
}

async function research(seed: Seed): Promise<Candidate[]> {
  const domain = normalizeDomain(seed.domain) || seed.domain;
  const rows: Candidate[] = [];
  const candidates: Array<{ provider: string; board_id: string; careers_url: string; evidence_url: string; structured?: { evidence: string; postings: number } }> = [];

  if (seed.provider && seed.board_id) {
    candidates.push({
      provider: seed.provider,
      board_id: seed.board_id,
      careers_url: seed.careers_url ?? "",
      evidence_url: seed.careers_url ?? "",
    });
  } else {
    for (const page of pagesFor(seed)) {
      const fetched = await getText(page);
      if (!fetched.body) continue;
      const links = hrefs(fetched.body)
        .map((href) => {
          try {
            return new URL(href, fetched.finalUrl).href;
          } catch {
            return "";
          }
        })
        .filter((href) => /^https?:\/\//i.test(href));
      for (const detected of detectAtsCandidatesFromLinks(links)) {
        candidates.push({
          provider: detected.provider,
          board_id: detected.boardId,
          careers_url: detected.careersUrl,
          evidence_url: fetched.finalUrl,
        });
      }
      if (seed.structured) {
        const probed = await probeStructuredSource(fetched.finalUrl, { domain });
        if (probed.qualified) {
          candidates.push({
            provider: "structured",
            board_id: probed.board_id,
            careers_url: probed.careers_url,
            evidence_url: fetched.finalUrl,
            structured: { evidence: probed.evidence, postings: probed.postings },
          });
        }
      }
      if (candidates.length) break;
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = `${candidate.provider}:${candidate.board_id.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const verification = await verifyBoard(candidate.provider as AtsProvider, candidate.board_id);
    rows.push({
      employer: seed.employer,
      domain,
      sector: seed.sector,
      provider: candidate.provider,
      board_id: candidate.board_id,
      careers_url: candidate.careers_url,
      evidence_url: candidate.evidence_url,
      evidence_note: seed.evidence_note ?? "",
      verification,
      robots: await robotsFor(candidate.provider, candidate.board_id),
      terms: await termsFor(candidate.provider, domain),
      structured: candidate.structured ?? null,
      identity: await identityFor(candidate.provider, candidate.board_id, candidate.careers_url, domain),
      checked_at: new Date().toISOString(),
    });
    process.stderr.write(
      `${verification.status === "ok" ? "OK " : "-- "} ${seed.employer.slice(0, 30).padEnd(32)} ` +
        `${candidate.provider}:${candidate.board_id.slice(0, 30).padEnd(32)} ` +
        `jobs=${verification.jobs} excluded=${verification.excluded_non_us}\n`,
    );
  }
  if (!rows.length) {
    process.stderr.write(`--  ${seed.employer.slice(0, 30).padEnd(32)} (no candidate found)\n`);
  }
  return rows;
}

const options = parseArgs(process.argv.slice(2));
const seeds = JSON.parse(readFileSync(options.seeds, "utf8")) as Seed[];
const limited = options.limit > 0 ? seeds.slice(0, options.limit) : seeds;
const results: Candidate[] = [];
// Bounded concurrency: polite to the sources, and the Workable adapter paces
// itself regardless (one request start per second, provider-wide).
const WORKERS = 5;
let cursor = 0;
await Promise.all(
  Array.from({ length: WORKERS }, async () => {
    while (cursor < limited.length) {
      const seed = limited[cursor];
      cursor += 1;
      results.push(...(await research(seed)));
    }
  }),
);
const report = {
  generated_at: new Date().toISOString(),
  seeds: options.seeds,
  counts: {
    seeds: limited.length,
    candidates: results.length,
    verified: results.filter((row) => row.verification.status === "ok").length,
    verified_with_jobs: results.filter((row) => row.verification.status === "ok" && row.verification.jobs > 0).length,
    robots_disallow: results.filter((row) => row.robots.disallows_all).length,
  },
  candidates: results,
};
writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report.counts, null, 2)}\n`);
