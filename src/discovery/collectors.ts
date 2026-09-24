// Per-source collectors (real research, M2). A collector turns one cleared
// source's public payload into employer leads carrying hiring evidence.
//
// Collectors never fetch a source by themselves: the pipeline asks the gate
// first, then hands the receipt here (VAL-MAN-003 — gated sources are never
// fetched). Sector labels are only taken from the source when the source states
// them; otherwise a NON-AUTHORITATIVE `sector_hint` is attached for review and
// the committed `sector` stays "" (unknown sectors are never bucketed —
// VAL-MAN-020 is enforced on the manifest entry, not guessed here).
import type { LeadCandidate, SourceReceipt } from "./types";
import { isBlockedEmployerHost } from "./leads";

export type DiscoveryResponse = { status: number; body: string };

export type DiscoveryTransport = {
  /** Every URL this transport was asked for, in order. */
  readonly requests: string[];
  get(url: string): Promise<DiscoveryResponse>;
};

export type DiscoveryFetch = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export type HttpTransportOptions = {
  fetchImpl?: DiscoveryFetch;
  userAgent?: string;
  /** Minimum spacing between requests to the same host (politeness). */
  minIntervalMs?: number;
  /** Injectable clock/sleeper for offline tests. */
  sleep?: (ms: number) => Promise<void>;
};

export const DISCOVERY_USER_AGENT =
  "GENERAL-JOBS-INDEX/1.0 discovery-lead-collector (contact: repo maintainer)";

/**
 * The real transport: one HTTP GET per call, identifying itself, never
 * retrying a non-2xx into a "success", and pacing requests per host.
 */
export function createHttpTransport(options: HttpTransportOptions = {}): DiscoveryTransport {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as DiscoveryFetch);
  const userAgent = options.userAgent ?? DISCOVERY_USER_AGENT;
  const minInterval = options.minIntervalMs ?? 1_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const requests: string[] = [];
  const lastHit = new Map<string, number>();
  return {
    requests,
    async get(url: string) {
      requests.push(url);
      const host = new URL(url).hostname;
      const previous = lastHit.get(host);
      const now = Date.now();
      if (previous !== undefined && now - previous < minInterval) {
        await sleep(minInterval - (now - previous));
      }
      lastHit.set(host, Date.now());
      const response = await fetchImpl(url, {
        headers: { "user-agent": userAgent, accept: "application/json, text/html;q=0.9" },
      });
      return { status: response.status, body: await response.text() };
    },
  };
}

/** Offline transport backed by fixture pages (keyed by exact URL). */
export function createFixtureTransport(
  pages: Record<string, { status?: number; body: string }>,
): DiscoveryTransport {
  const requests: string[] = [];
  return {
    requests,
    async get(url: string) {
      requests.push(url);
      const page = pages[url];
      if (!page) {
        throw new TypeError(`fixture transport: unexpected_request ${url}`);
      }
      return { status: page.status ?? 200, body: page.body };
    },
  };
}

export type SourceCollector = (
  receipt: SourceReceipt,
  transport: DiscoveryTransport,
  context: { collectedAt: string },
) => Promise<LeadCandidate[]>;

// ---------------------------------------------------------------------------
// Small parsing helpers (HTML/JSON shapes of the public sources)
// ---------------------------------------------------------------------------

export function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function linksInHtml(html: string): string[] {
  const found = new Set<string>();
  const pattern = /href\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const url = decodeEntities(match[1]).trim();
    if (/^https?:\/\//i.test(url)) found.add(url);
  }
  const bare = /https?:\/\/[^\s"'<>)]+/gi;
  while ((match = bare.exec(html)) !== null) {
    found.add(decodeEntities(match[0]).replace(/[.,;]+$/, ""));
  }
  return [...found];
}

/** Non-authoritative sector hint from free text (review aid, never committed). */
const SECTOR_HINTS: { sector: string; pattern: RegExp }[] = [
  { sector: "healthcare", pattern: /\b(health\w*|medical\w*|clinic\w*|hospitals?|hospice|physician\w*|dental|patient\w*|pharma\w*|biotech|nursing|therap\w*)\b/i },
  { sector: "finance", pattern: /\b(bank\w*|financ\w*|capital|invest\w*|insur\w*|payment\w*|fintech|lending|credit|trading|accounting|payroll)\b/i },
  { sector: "education", pattern: /\b(education|university|colleges?|school\w*|learning|academ\w*|teach\w*|student\w*|tutor\w*|curriculum)\b/i },
  { sector: "manufacturing", pattern: /\b(manufactur\w*|factor(?:y|ies)|industrial|machin\w*|fabricat\w*|assembl\w*|robotic\w*|hardware|automotive|aerospace)\b/i },
  { sector: "retail", pattern: /\b(retail\w*|shops?|stores?|ecommerce|e-commerce|marketplace|commerce|consumer|merchandis\w*|grocery)\b/i },
  { sector: "hospitality", pattern: /\b(hotels?|restaurants?|hospitality|travel|tourism|kitchen|catering|resorts?|food|concierge|housekeeping|front desk)\b/i },
  { sector: "logistics", pattern: /\b(logistic\w*|freight|shipping|supply chain|warehouse\w*|deliver\w*|truck\w*|fleet|distribution|transport\w*|fulfil\w*)\b/i },
];

export function sectorHintFor(...parts: (string | undefined)[]): string {
  const text = parts.filter(Boolean).join(" ");
  for (const { sector, pattern } of SECTOR_HINTS) {
    if (pattern.test(text)) return sector;
  }
  return "";
}

/** Hosts that are job boards rather than the employer's own domain. */
const ATS_HOSTS = [
  // The 7 families this index resolves boards for.
  "jobs.ashbyhq.com",
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
  "boards-api.greenhouse.io",
  "grnh.se",
  "jobs.lever.co",
  "apply.workable.com",
  "workable.com",
  "smartrecruiters.com",
  "recruitee.com",
  "jobs.personio.de",
  "jobs.personio.com",
  // Other hosted boards: not resolvable by this index's 7 families, and never
  // mistaken for the employer's own domain.
  "bamboohr.com",
  "teamtailor.com",
  "jobvite.com",
  "icims.com",
  "myworkdayjobs.com",
  "workday.com",
  "taleo.net",
  "brassring.com",
  "successfactors.com",
  "ultipro.com",
  "paylocity.com",
  "breezy.hr",
  "jazzhr.com",
  "hirehive.com",
  "pinpointhq.com",
  "homerun.co",
  "jobscore.com",
  "applytojob.com",
  "ashbyhq.com",
  "lever.co",
];

export function isAtsHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return ATS_HOSTS.some((ats) => host === ats || host.endsWith(`.${ats}`));
  } catch {
    return false;
  }
}

/**
 * First non-ATS http(s) link's host — the employer's own domain, when stated.
 * `excludeHosts` are SOURCE brand tokens (e.g. "arbeitnow"): a link on any host
 * containing one of them belongs to the source, not to the employer. Social/media
 * and fixture-jail hosts are skipped the same way (2026-09-24 Deepl incident: a
 * social link must never be derived as the employer's domain), so the scan keeps
 * looking for a host the employer actually owns.
 */
export function employerDomainFrom(links: readonly string[], excludeHosts: readonly string[] = []): string {
  for (const link of links) {
    if (isAtsHost(link)) continue;
    try {
      const host = new URL(link).hostname.toLowerCase().replace(/^www\./, "");
      if (isBlockedEmployerHost(host)) continue;
      if (
        excludeHosts.some(
          (excluded) =>
            host === excluded || host.endsWith(`.${excluded}`) || host.includes(excluded.toLowerCase()),
        )
      ) {
        continue;
      }
      if (host.includes(".")) return host;
    } catch {
      continue;
    }
  }
  return "";
}

function jsonBody(response: DiscoveryResponse, url: string): unknown {
  if (response.status !== 200) {
    throw new Error(`Source responded ${response.status} for ${url} — no leads collected.`);
  }
  return JSON.parse(response.body) as unknown;
}

// ---------------------------------------------------------------------------
// Collectors
// ---------------------------------------------------------------------------

/**
 * Hacker News "Who is hiring?" threads via the public Algolia search API: the
 * hiring posts are the evidence, the links inside them carry the employer's
 * own careers/ATS board.
 *
 * Thread shape (measured on the live September 2026 thread): the newest comment
 * pages are replies, the OLDEST pages carry the top-level hiring posts, and a
 * top-level comment is the one whose `parent_id` equals the story id. Only
 * top-level posts carrying at least one link become leads — replies never do.
 */
const HN_NOISE_OPENER =
  /^(this is|we are|we're|hello|hi\b|heads up|don't bother|interested|feedback|location|apply|hiring|email|note\b|edit\b|update\b|remote\b|onsite|salary|compensation|about\b|if\b|senior\b|staff\b|principal\b|lead\b|full[- ]stack|frontend|backend|software\b|product\b|marketing\b|sales\b|data\b|design\b|devops|engineering\b|https?:|-|\*)/i;
const HN_ROLE_WORD =
  /\b(engineer|engineering|developer|manager|designer|analyst|scientist|architect|director|advocate|consultant|intern|recruiter|marketer|specialist|administrator|coordinator|writer|editor)\b/i;

/** A plausible employer name from an HN hiring post's first segment. */
export function hnCompanyFromSegment(segment: string): string {
  const company = segment.replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "");
  if (company.length < 2 || company.length > 60) return "";
  if (company.split(" ").length > 8) return "";
  if (HN_NOISE_OPENER.test(company)) return "";
  if (HN_ROLE_WORD.test(company)) return "";
  if (!/[a-z]/i.test(company)) return "";
  return company;
}

export const collectHnWhoIsHiring: SourceCollector = async (receipt, transport) => {
  const storySearch =
    "https://hn.algolia.com/api/v1/search_by_date?query=%22Ask%20HN%3A%20Who%20is%20hiring%22&tags=story&hitsPerPage=3";
  const stories = jsonBody(await transport.get(storySearch), storySearch) as {
    hits?: { objectID?: string; title?: string }[];
  };
  const story = (stories.hits ?? []).find((hit) => /who is hiring/i.test(hit.title ?? ""));
  if (!story?.objectID) return [];
  const leads: LeadCandidate[] = [];
  for (const page of [0, 1, 2, 3]) {
    const commentsUrl = `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${story.objectID}&hitsPerPage=100&page=${page}`;
    const comments = jsonBody(await transport.get(commentsUrl), commentsUrl) as {
      hits?: { objectID?: string; comment_text?: string; parent_id?: string | number }[];
    };
    for (const hit of comments.hits ?? []) {
      if (!hit.objectID || !hit.comment_text) continue;
      if (String(hit.parent_id ?? "") !== String(story.objectID)) continue;
      const text = decodeEntities(hit.comment_text).replace(/<[^>]*>/g, " ");
      const links = linksInHtml(hit.comment_text);
      if (links.length === 0) continue;
      const segments = text.split("|").map((segment) => segment.replace(/\s+/g, " ").trim());
      const company = hnCompanyFromSegment(segments[0] ?? "");
      if (!company) continue;
      leads.push({
        source_id: receipt.source_id,
        employer: company,
        domain: employerDomainFrom(links, ["ycombinator"]),
        sector_hint: sectorHintFor(company, text.slice(0, 400)),
        title: (segments[1] ?? "").slice(0, 120),
        links,
        evidence_url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
        payload: { thread: story.objectID },
      });
    }
  }
  return leads;
};

/** Himalayas' documented public jobs feed (cursor-paged; first page only here). */
export const collectHimalayasJobs: SourceCollector = async (receipt, transport) => {
  const url = "https://himalayas.app/jobs/api?limit=100";
  const payload = jsonBody(await transport.get(url), url) as {
    jobs?: {
      title?: string;
      companyName?: string;
      companySlug?: string;
      applicationLink?: string;
      guid?: string;
      description?: string;
      locationRestrictions?: string[];
    }[];
  };
  const leads: LeadCandidate[] = [];
  for (const job of payload.jobs ?? []) {
    const company = (job.companyName ?? "").trim();
    if (!company) continue;
    const links = [job.applicationLink, job.guid].filter(
      (link): link is string => typeof link === "string" && /^https?:\/\//i.test(link),
    );
    const evidence = links[0] ?? (job.guid ? job.guid : "");
    if (!evidence) continue;
    leads.push({
      source_id: receipt.source_id,
      employer: company,
      domain: employerDomainFrom(links, ["himalayas"]),
      sector_hint: sectorHintFor(company, job.title, job.description),
      title: job.title,
      location: (job.locationRestrictions ?? []).join(", "),
      links,
      evidence_url: evidence,
      payload: { companySlug: job.companySlug },
    });
  }
  return leads;
};

/** Arbeitnow's public job-board API (explicitly published for job boards). */
export const collectArbeitnowJobs: SourceCollector = async (receipt, transport) => {
  const url = "https://www.arbeitnow.com/api/job-board-api";
  const payload = jsonBody(await transport.get(url), url) as {
    data?: {
      slug?: string;
      company_name?: string;
      title?: string;
      description?: string;
      url?: string;
      tags?: string[];
      location?: string;
    }[];
  };
  const leads: LeadCandidate[] = [];
  for (const job of payload.data ?? []) {
    const company = (job.company_name ?? "").trim();
    const posting = (job.url ?? "").trim();
    if (!company || !posting) continue;
    const links = [posting, ...linksInHtml(job.description ?? "")];
    leads.push({
      source_id: receipt.source_id,
      employer: company,
      domain: employerDomainFrom(links, ["arbeitnow"]),
      sector_hint: sectorHintFor(company, job.title, (job.tags ?? []).join(" ")),
      title: job.title,
      location: job.location,
      links,
      evidence_url: posting,
      payload: { slug: job.slug, tags: (job.tags ?? []).slice(0, 6) },
    });
  }
  return leads;
};

/** Remote OK's public API (attribution required by its API terms — see receipt). */
export const collectRemoteOkJobs: SourceCollector = async (receipt, transport) => {
  const url = "https://remoteok.com/api";
  const payload = jsonBody(await transport.get(url), url) as unknown;
  const rows = Array.isArray(payload) ? payload : [];
  const leads: LeadCandidate[] = [];
  for (const row of rows) {
    const job = row as {
      company?: string;
      position?: string;
      url?: string;
      apply_url?: string;
      tags?: string[];
      location?: string;
      legal?: string;
    };
    if (job.legal || !job.company || !job.url) continue;
    const links = [job.apply_url, job.url].filter(
      (link): link is string => typeof link === "string" && /^https?:\/\//i.test(link),
    );
    leads.push({
      source_id: receipt.source_id,
      employer: job.company.trim(),
      domain: employerDomainFrom(links, ["remoteok"]),
      sector_hint: sectorHintFor(job.company, job.position, (job.tags ?? []).join(" ")),
      title: job.position,
      location: job.location,
      links,
      evidence_url: job.url,
      payload: { tags: (job.tags ?? []).slice(0, 6) },
    });
  }
  return leads;
};

/** NYC Open Data "Jobs NYC Postings": one agency employer, many posting rows. */
export const collectNycJobPostings: SourceCollector = async (receipt, transport) => {
  const url =
    "https://data.cityofnewyork.us/resource/kpav-sd4t.json?$limit=200&$order=posting_updated%20DESC";
  const payload = jsonBody(await transport.get(url), url) as {
    job_id?: string;
    agency?: string;
    business_title?: string;
    job_category?: string;
    work_location?: string;
  }[];
  const agencySectors: Record<string, string> = {
    "DEPARTMENT OF EDUCATION": "education",
    "NYC HEALTH + HOSPITALS": "healthcare",
    "DEPARTMENT OF HEALTH AND MENTAL HYGIENE": "healthcare",
    "DEPARTMENT OF FINANCE": "finance",
    "OFFICE OF THE COMPTROLLER": "finance",
    "DEPARTMENT OF TRANSPORTATION": "logistics",
    "DEPARTMENT OF SANITATION": "logistics",
  };
  const leads: LeadCandidate[] = [];
  for (const row of Array.isArray(payload) ? payload : []) {
    const agency = (row.agency ?? "").trim();
    if (!agency || !row.job_id) continue;
    const sector = agencySectors[agency.toUpperCase()] ?? "";
    leads.push({
      source_id: receipt.source_id,
      employer: agency,
      domain: "nyc.gov",
      sector,
      sector_hint: sector || sectorHintFor(agency, row.business_title),
      title: row.business_title,
      location: row.work_location,
      links: [],
      evidence_url: `https://data.cityofnewyork.us/resource/kpav-sd4t.json?job_id=${row.job_id}`,
      payload: { job_id: row.job_id, job_category: row.job_category },
    });
  }
  return leads;
};

/**
 * Cambridge Open Data's OFLC PERM/LCA extract (PDDL). The rows are employer-
 * ANONYMOUS: the city-level aggregation publishes program/NAICS/SOC detail but
 * no employer name, so this cleared source can never produce an employer lead.
 * The collector returns zero leads and the receipt records why — the honest
 * outcome, not a fabricated employer.
 */
export const collectCambridgeLcaExtract: SourceCollector = async (receipt, transport) => {
  const url = "https://data.cambridgema.gov/resource/fmbp-nphb.json?$limit=100";
  const payload = jsonBody(await transport.get(url), url) as { naics_sector?: string }[];
  void payload;
  void receipt;
  return [];
};

export const BUILT_IN_COLLECTORS: Record<string, SourceCollector> = {
  "hn-who-is-hiring": collectHnWhoIsHiring,
  "himalayas-remote-jobs": collectHimalayasJobs,
  "arbeitnow-job-board": collectArbeitnowJobs,
  "remoteok-api": collectRemoteOkJobs,
  "nyc-jobs-postings": collectNycJobPostings,
  "cambridge-lca-perm-open-data": collectCambridgeLcaExtract,
};
