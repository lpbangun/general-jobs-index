// Per-source collectors (real research, M2). A collector turns one cleared
// source's public payload into employer leads carrying hiring evidence.
//
// Collectors never fetch a source by themselves: the pipeline asks the gate
// first, then hands the receipt here (VAL-MAN-003 — gated sources are never
// fetched). Sector labels are only taken from the source when the source states
// them; otherwise a NON-AUTHORITATIVE `sector_hint` is attached for review and
// the committed `sector` stays "" (unknown sectors are never bucketed —
// VAL-MAN-020 is enforced on the manifest entry, not guessed here).
import { lookup as nodeLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { Readable } from "node:stream";
import type { LeadCandidate, SourceReceipt, WikidataEmployerEvidence } from "./types";
import { isBlockedEmployerHost, normalizeDomain } from "./leads";
import { sourceAttribution } from "./source-attribution";

export type DiscoveryResponse = { status: number; statusText?: string; body: string; headers?: Headers };

export type DiscoveryTransport = {
  /** Every HTTP request attempt (including redirects), in order. */
  readonly requests: string[];
  /** Response bytes consumed, including redirects and failed bounded reads. */
  readonly bytesRead?: number;
  get(url: string): Promise<DiscoveryResponse>;
};

export type DiscoveryFetch = typeof fetch;
export type DiscoveryAddressLookup = (hostname: string) => Promise<string[]>;

export type HttpTransportOptions = {
  /** Test-only fake response transport; requires an injected resolver and never opens a socket. */
  fetchImpl?: DiscoveryFetch;
  /** Offline test seam for the pinned request (receives the exact validated socket IP). */
  requestPinned?: (url: URL, address: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
  userAgent?: string;
  /** Minimum spacing between requests to the same host (politeness). */
  minIntervalMs?: number;
  /** Per-document and cycle-wide byte limits are enforced while reading. */
  maxResponseBytes?: number;
  maxTotalBytes?: number;
  maxRequests?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Exact receipt-approved collector hosts; no caller URL or implicit subdomain is allowed. */
  allowedHosts?: readonly string[];
  resolveAddresses?: DiscoveryAddressLookup;
  /** Recheck durable stop and shared budgets immediately before each HTTP hop. */
  onRequestAttempt?: (url: string, requestCount: number, responseBytes: number) => Promise<void>;
  /** Injectable clock/sleeper for offline tests. */
  sleep?: (ms: number) => Promise<void>;
};

export const DISCOVERY_USER_AGENT =
  "GENERAL-JOBS-INDEX/1.0 discovery-lead-collector (contact: repo maintainer)";

/**
 * The real transport: one HTTP GET per call, identifying itself, never
 * retrying a non-2xx into a "success", and pacing requests per host.
 */
const COLLECTOR_HOSTS = [
  "hn.algolia.com",
  "himalayas.app",
  "www.arbeitnow.com",
  "remoteok.com",
  "data.cityofnewyork.us",
  "data.cambridgema.gov",
  "query.wikidata.org",
] as const;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const octets = address.split(".").map(Number);
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b, c] = octets as [number, number, number, number];
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (version !== 6) return false;
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice("::ffff:".length);
    return isIP(mapped) === 4 && isPublicAddress(mapped);
  }
  const segments = lower.split(":");
  const first = Number.parseInt(segments[0] || "0", 16);
  const second = Number.parseInt(segments[1] || "0", 16);
  if (first === 0x2001 && second <= 0x01ff) return false;
  if (first === 0x2002 || first === 0x3fff || lower.startsWith("2001:db8:")) return false;
  return first >= 0x2000 && first <= 0x3fff;
}

export function validateDiscoveryTarget(
  rawUrl: string,
  allowedHosts: readonly string[] = COLLECTOR_HOSTS,
): URL {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error("discovery_url_invalid"); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443") || url.username || url.password ||
      host.endsWith(".") || !host.includes(".") || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") || isIP(host)) {
    throw new Error("discovery_ssrf_private_target_refused");
  }
  if (!allowedHosts.some((allowed) => host === allowed.toLowerCase())) {
    throw new Error("discovery_host_not_receipt_approved");
  }
  return url;
}

async function withinDeadline<T>(
  operation: Promise<T>,
  deadline: number,
  onTimeout?: () => void,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    onTimeout?.();
    throw new Error("discovery_request_timeout");
  }
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      onTimeout?.();
      reject(new Error("discovery_request_timeout"));
    }, remaining);
  });
  try {
    const result = await Promise.race([operation, timeout]);
    if (expired) throw new Error("discovery_request_timeout");
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function boundedResponseText(
  response: Response,
  maxBytes: number,
  deadline: number,
  onBytes: (bytes: number) => void,
): Promise<{ body: string; bytes: number }> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    void response.body?.cancel("discovery response too large").catch(() => undefined);
    throw new Error("discovery_response_too_large");
  }
  if (!response.body) return { body: "", bytes: 0 };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await withinDeadline(reader.read(), deadline, () => {
        void reader.cancel("discovery response read timed out").catch(() => undefined);
      });
      if (part.done) break;
      bytes += part.value.byteLength;
      onBytes(part.value.byteLength);
      if (bytes > maxBytes) {
        void reader.cancel("discovery response too large").catch(() => undefined);
        throw new Error("discovery_response_too_large");
      }
      chunks.push(part.value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* A timed-out read is cancelled and its body discarded. */ }
  }
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return { body: new TextDecoder().decode(output), bytes };
}

function responseHeaders(raw: Record<string, string | string[] | number | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, String(value));
  }
  return headers;
}

function pinnedHttpsGet(url: URL, address: string, signal: AbortSignal, userAgent: string): Promise<Response> {
  const family = isIP(address);
  if (family !== 4 && family !== 6) return Promise.reject(new Error("discovery_ssrf_private_or_unresolved_target_refused"));
  return new Promise((resolve, reject) => {
    const lookup = ((_: string, options: unknown, callback: unknown) => {
      const complete = callback as (
        error: NodeJS.ErrnoException | null,
        addressOrAll: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void;
      if (typeof options === "object" && options !== null && "all" in options && options.all === true) {
        complete(null, [{ address, family }]);
      } else {
        complete(null, address, family);
      }
    }) as NonNullable<RequestOptions["lookup"]>;
    const headers = {
      "user-agent": userAgent,
      accept: "application/json, text/html;q=0.9",
      "accept-encoding": "identity",
    };
    const request = httpsRequest(url, {
      method: "GET",
      headers,
      lookup,
      servername: url.hostname.replace(/^\[|\]$/g, ""),
      rejectUnauthorized: true,
      signal,
    }, (incoming) => {
      const status = incoming.statusCode ?? 502;
      const headers = responseHeaders(incoming.headers);
      const body = [204, 205, 304].includes(status)
        ? (incoming.resume(), null)
        : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status, headers }));
    });
    request.once("error", reject);
    request.end();
  });
}

export function createHttpTransport(options: HttpTransportOptions = {}): DiscoveryTransport {
  if ((options.fetchImpl || options.requestPinned) && !options.resolveAddresses) {
    throw new Error("Injected discovery transports must also inject DNS answers; real DNS is never implicit in tests.");
  }
  if (options.fetchImpl && options.requestPinned) {
    throw new Error("Configure only one injected discovery transport.");
  }
  const userAgent = options.userAgent ?? DISCOVERY_USER_AGENT;
  const minInterval = options.minIntervalMs ?? 1_000;
  const maxResponseBytes = options.maxResponseBytes ?? 2_000_000;
  const maxTotalBytes = options.maxTotalBytes ?? 10_000_000;
  const maxRequests = options.maxRequests ?? 30;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 10_000);
  const maxRedirects = options.maxRedirects ?? 3;
  const allowedHosts = options.allowedHosts ?? COLLECTOR_HOSTS;
  const resolveAddresses = options.resolveAddresses ?? (async (hostname) =>
    (await nodeLookup(hostname, { all: true, verbatim: true })).map((row) => row.address));
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const requests: string[] = [];
  const lastHit = new Map<string, number>();
  const hostTails = new Map<string, Promise<void>>();
  let requestReservations = 0;
  let totalBytes = 0;
  let responseBytesRead = 0;
  let reservedBytes = 0;

  async function paceHost(host: string, deadline: number): Promise<void> {
    const previous = hostTails.get(host) ?? Promise.resolve();
    let release: () => void = () => {};
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => turn);
    hostTails.set(host, tail);
    try {
      await withinDeadline(previous, deadline);
      const hit = lastHit.get(host);
      const remaining = hit === undefined ? 0 : minInterval - (Date.now() - hit);
      if (remaining > 0) await withinDeadline(sleep(remaining), deadline);
      lastHit.set(host, Date.now());
    } finally {
      release();
      if (hostTails.get(host) === tail) hostTails.delete(host);
    }
  }

  return {
    requests,
    get bytesRead() { return responseBytesRead; },
    async get(rawUrl: string) {
      let current = validateDiscoveryTarget(rawUrl, allowedHosts);
      const deadline = Date.now() + timeoutMs;
      for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
        if (requests.length + requestReservations >= maxRequests) {
          throw new Error("discovery_request_budget_exhausted");
        }
        await options.onRequestAttempt?.(current.href, requests.length + requestReservations + 1, responseBytesRead);
        const responseAllowance = Math.min(maxResponseBytes, maxTotalBytes - totalBytes - reservedBytes);
        if (responseAllowance <= 0) throw new Error("discovery_cycle_byte_budget_exhausted");
        requestReservations += 1;
        reservedBytes += responseAllowance;
        let requestReserved = true;
        let bytesReserved = true;
        try {
          const host = current.hostname.toLowerCase();
          const addresses = await withinDeadline(Promise.resolve().then(() => resolveAddresses(host)), deadline);
          if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
            throw new Error("discovery_ssrf_private_or_unresolved_target_refused");
          }
          await paceHost(host, deadline);
          const address = addresses[0]!;
          const headers = {
            "user-agent": userAgent,
            accept: "application/json, text/html;q=0.9",
            "accept-encoding": "identity",
          };
          const remainingMs = Math.max(1, deadline - Date.now());
          const signal = AbortSignal.timeout(remainingMs);
          requests.push(current.href);
          requestReservations -= 1;
          requestReserved = false;
          const responsePromise = options.fetchImpl
            ? options.fetchImpl(current, { redirect: "manual", headers, signal })
            : options.requestPinned
              ? options.requestPinned(current, address, { headers, signal })
              : pinnedHttpsGet(current, address, signal, userAgent);
          const response = await withinDeadline(responsePromise, deadline);
          if (REDIRECT_STATUSES.has(response.status)) {
            const location = response.headers.get("location");
            const encoding = response.headers.get("content-encoding");
            if (encoding && encoding.toLowerCase() !== "identity") {
              void response.body?.cancel("unsupported content encoding").catch(() => undefined);
              throw new Error("discovery_content_encoding_unsupported");
            }
            await boundedResponseText(response, responseAllowance, deadline, (size) => {
              responseBytesRead += size;
              totalBytes += size;
            });
            reservedBytes -= responseAllowance;
            bytesReserved = false;
            if (!location) throw new Error("discovery_redirect_missing_location");
            if (redirect === maxRedirects) throw new Error("discovery_redirect_limit_exceeded");
            let next: URL;
            try { next = new URL(location, current); } catch { throw new Error("discovery_redirect_invalid"); }
            validateDiscoveryTarget(next.href, allowedHosts);
            if (next.hostname.toLowerCase() !== new URL(rawUrl).hostname.toLowerCase()) {
              throw new Error("discovery_redirect_host_changed");
            }
            current = next;
            continue;
          }
          const encoding = response.headers.get("content-encoding");
          if (encoding && encoding.toLowerCase() !== "identity") {
            void response.body?.cancel("unsupported content encoding").catch(() => undefined);
            throw new Error("discovery_content_encoding_unsupported");
          }
          const responseText = await boundedResponseText(response, responseAllowance, deadline, (size) => {
            responseBytesRead += size;
            totalBytes += size;
          });
          reservedBytes -= responseAllowance;
          bytesReserved = false;
          return { status: response.status, statusText: response.statusText, body: responseText.body, headers: response.headers };
        } finally {
          if (requestReserved) requestReservations -= 1;
          if (bytesReserved) reservedBytes -= responseAllowance;
        }
      }
      throw new Error("discovery_redirect_limit_exceeded");
    },
  };
}

/** Offline transport backed by fixture pages (keyed by exact URL). */
export function createFixtureTransport(
  pages: Record<string, { status?: number; statusText?: string; body: string; headers?: Record<string, string> }>,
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
      return { status: page.status ?? 200, statusText: page.statusText, body: page.body, headers: new Headers(page.headers) };
    },
  };
}

export type SourceCollectorResult = {
  leads: LeadCandidate[];
  supportingEvidence: WikidataEmployerEvidence[];
};

export type SourceCollector = (
  receipt: SourceReceipt,
  transport: DiscoveryTransport,
  context: { collectedAt: string },
) => Promise<LeadCandidate[]>;

export type SupportingEvidenceCollector = (
  receipt: SourceReceipt,
  transport: DiscoveryTransport,
  context: { collectedAt: string },
) => Promise<SourceCollectorResult>;

type DiscoveryCollector = SourceCollector | SupportingEvidenceCollector;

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

export const WIKIDATA_EMPLOYER_SOURCE_ID = "wikidata-employer-directory";
const WIKIDATA_EMPLOYER_QUERY = `SELECT ?company ?companyLabel ?officialWebsite ?country ?industryLabel WHERE {
  ?company wdt:P31/wdt:P279* wd:Q4830453;
    wdt:P856 ?officialWebsite.
  OPTIONAL { ?company wdt:P17 ?country. }
  OPTIONAL { ?company wdt:P452 ?industry. }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}
LIMIT 100`;

/** Build one fixed, result-bounded Wikidata SPARQL query at the cleared endpoint. */
export function wikidataEmployerRequestUrl(rawUrl: string): string {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error("wikidata_directory_endpoint_invalid"); }
  if (url.protocol !== "https:" || url.hostname !== "query.wikidata.org" || url.port ||
      url.username || url.password || url.pathname !== "/sparql") {
    throw new Error("wikidata_directory_endpoint_not_approved");
  }
  url.searchParams.set("query", WIKIDATA_EMPLOYER_QUERY);
  url.searchParams.set("format", "json");
  return url.href;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function bindingText(bindings: Record<string, unknown>, key: string): string {
  const binding = record(bindings[key]);
  return typeof binding?.value === "string" ? binding.value.trim() : "";
}

/** Parse compact entity, label, official-site, country and source-stated industry evidence (never descriptions). */
export function parseWikidataEmployerEvidence(raw: unknown, sourceId = WIKIDATA_EMPLOYER_SOURCE_ID): WikidataEmployerEvidence[] {
  const results = record(record(raw)?.results);
  const bindings = results?.bindings;
  if (!Array.isArray(bindings)) throw new Error("wikidata_directory_results_invalid");
  if (bindings.length > 100) throw new Error("wikidata_directory_result_limit_exceeded");
  const candidates = new Map<string, WikidataEmployerEvidence[]>();
  for (const item of bindings) {
    const row = record(item);
    if (!row) continue;
    const entity = bindingText(row, "company");
    const qidMatch = entity.match(/^https?:\/\/www\.wikidata\.org\/entity\/(Q[0-9]+)$/i);
    const label = bindingText(row, "companyLabel");
    const website = bindingText(row, "officialWebsite");
    const industryLabel = bindingText(row, "industryLabel");
    if (!qidMatch || !label || label.length > 160 || !website || website.length > 2048) continue;
    let officialUrl: URL;
    try { officialUrl = new URL(website); } catch { continue; }
    if (officialUrl.protocol !== "https:" || officialUrl.port || officialUrl.username || officialUrl.password ||
        officialUrl.hostname.endsWith(".") || officialUrl.hostname.endsWith(".local") ||
        officialUrl.hostname.endsWith(".localhost") || officialUrl.hostname.endsWith(".internal") ||
        isIP(officialUrl.hostname) || officialUrl.hostname === "localhost") continue;
    const domain = normalizeDomain(officialUrl.href);
    if (!domain || isBlockedEmployerHost(domain)) continue;
    const qid = qidMatch[1]!.toUpperCase();
    const country = bindingText(row, "country").match(/^https?:\/\/www\.wikidata\.org\/entity\/(Q[0-9]+)$/i)?.[1]?.toUpperCase();
    const evidence: WikidataEmployerEvidence = {
      source_id: sourceId,
      qid,
      entity_url: `https://www.wikidata.org/entity/${qid}`,
      employer_label: label,
      official_website: officialUrl.href,
      domain,
      ...(industryLabel && industryLabel.length <= 160 ? { industry_labels: [industryLabel] } : {}),
      ...(country ? { country_qid: country } : {}),
    };
    const bucket = candidates.get(domain);
    if (bucket) bucket.push(evidence);
    else candidates.set(domain, [evidence]);
  }
  return [...candidates.values()]
    .filter((matches) => new Set(matches.map((match) => match.qid)).size === 1)
    .map((matches) => {
      const first = matches[0]!;
      const industries = [...new Set(matches.flatMap((match) => match.industry_labels ?? []))].sort().slice(0, 8);
      return industries.length ? { ...first, industry_labels: industries } : first;
    });
}

/**
 * Wikidata's employer directory is evidence-only: its records enrich exact
 * domains already present in hiring leads and never create a standalone lead.
 * This collector is usable only after the normal source-receipt gate clears.
 */
export const collectWikidataEmployerDirectory: SupportingEvidenceCollector = async (receipt, transport) => {
  const url = wikidataEmployerRequestUrl(receipt.url);
  const payload = jsonBody(await transport.get(url), url);
  return {
    leads: [],
    supportingEvidence: parseWikidataEmployerEvidence(payload, receipt.source_id),
  };
};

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

/** Sanctioned API only: max20/page, at most five cursor pages, original source credit retained. */
export const collectHimalayasJobs: SourceCollector = async (receipt, transport) => {
  const leads: LeadCandidate[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const requestUrl = new URL("https://himalayas.app/jobs/api");
    requestUrl.searchParams.set("limit", "20");
    if (cursor !== null) requestUrl.searchParams.set("cursor", cursor);
    const url = requestUrl.href;
    const payload = jsonBody(await transport.get(url), url) as {
      nextCursor?: unknown;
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
    if (!Array.isArray(payload.jobs) || payload.jobs.length > 20) {
      throw new Error("himalayas_source_page_invalid");
    }
    for (const job of payload.jobs) {
      const company = (job.companyName ?? "").trim();
      const credit = sourceAttribution(receipt.source_id, job.guid) ??
        sourceAttribution(receipt.source_id, job.applicationLink);
      if (!company || !credit) continue;
      const links = [job.applicationLink, job.guid].filter(
        (link): link is string => typeof link === "string" && /^https?:\/\//i.test(link),
      );
      leads.push({
        source_id: receipt.source_id,
        employer: company,
        domain: employerDomainFrom(links, ["himalayas"]),
        sector_hint: sectorHintFor(company, job.title, job.description),
        title: job.title,
        location: (job.locationRestrictions ?? []).join(", "),
        links,
        evidence_url: credit.url,
        payload: { companySlug: job.companySlug },
      });
    }
    if (payload.nextCursor === undefined || payload.nextCursor === null || payload.nextCursor === "") break;
    if (typeof payload.nextCursor !== "string" || payload.nextCursor.length > 1024 ||
        seenCursors.has(payload.nextCursor)) throw new Error("himalayas_source_cursor_invalid");
    cursor = payload.nextCursor;
    seenCursors.add(cursor);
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
    if (job.legal || !job.company || !job.url || !sourceAttribution(receipt.source_id, job.url)) continue;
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

export const BUILT_IN_COLLECTORS: Record<string, DiscoveryCollector> = {
  [WIKIDATA_EMPLOYER_SOURCE_ID]: collectWikidataEmployerDirectory,
  "hn-who-is-hiring": collectHnWhoIsHiring,
  "himalayas-remote-jobs": collectHimalayasJobs,
  "arbeitnow-job-board": collectArbeitnowJobs,
  "remoteok-api": collectRemoteOkJobs,
  "nyc-jobs-postings": collectNycJobPostings,
  "cambridge-lca-perm-open-data": collectCambridgeLcaExtract,
};
