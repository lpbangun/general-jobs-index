import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  canonicalEndpoint,
  fetchCanonicalBoard,
  type NormalizedJob,
} from "../lib/ats-adapters";
import { parsePersonioPositions } from "../lib/personio-xml";
import { CANONICAL_VERIFIER_USER_AGENT } from "../lib/uas";
import { robotsAllows } from "../lib/public-web";
import {
  parseManifest,
  selectApprovedBoards,
  type ApprovedManifestBoard,
  type ManifestBoard,
} from "../ingest/manifest";
import { manifestRoot, validateManifest } from "../../manifest/validate.mjs";

type UsState = "confirmed_us" | "unknown" | "excluded_non_us";
type BoardStatus = "complete" | "partial" | "failed" | "skipped";
type HeaderInput = string | URL | Request;
type Clock = () => Date;
type Sleep = (milliseconds: number) => Promise<void>;
type JsonRecord = Record<string, unknown>;

type RawInventoryRow = {
  rawRowIndex: number;
  externalId: string | null;
  canonicalUrl: string | null;
  location: string;
  country: string;
  usState: UsState;
  observedAt: string;
};

type BoardMetrics = {
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  responseBytes: number;
  rawRows: RawInventoryRow[];
  blockedAttempts: number;
  retryAfterMs: number | null;
};

type RequestCounters = {
  httpRequests: number;
  successfulRequests: number;
  failedRequests: number;
  responseBytes: number;
  blockedRequests: number;
  redirectsDenied: number;
  oversizedResponses: number;
  statusCodes: Record<string, number>;
};

type BoardReceipt = {
  boardIndex: number;
  employer: string;
  provider: string | null;
  boardId: string | null;
  reviewStatus: string;
  permissionStatus: string | null;
  redistribution: string | null;
  status: BoardStatus;
  complete: boolean;
  requested: boolean;
  reason: string | null;
  startedAt: string | null;
  finishedAt: string;
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  responseBytes: number;
  rawSourceRowCount: number;
  normalizedJobCount: number;
  rawGeography: Record<UsState, number>;
  normalizedGeography: Record<UsState, number>;
  heldUnknownCount: number;
  duplicateSourceIds: number;
  duplicateSourceUrls: number;
  duplicateNormalizedIds: number;
  duplicateNormalizedUrls: number;
  robots: { url: string | null; result: string; cached: boolean };
  retryAfterMs: number | null;
  failure: string | null;
};

type StagedCollectionSummary = {
  runKey: string;
  status: "complete" | "partial" | "failed" | "interrupted";
  startedAt: string;
  finishedAt: string;
  manifestEntries: number;
  oldRegistryCohort: {
    manifestBoards: number;
    approvedPublicFeedBoards: number;
    completeBoards: number;
    completeNormalizedJobs: number;
    observedRawSourceRows: number;
  };
  novelUnapprovedCohort: {
    candidateFeeds: null;
    collectedBoards: 0;
    collectedJobs: 0;
    evidenceProvided: false;
    interpretation: string;
  };
  boards: {
    requested: number;
    successful: number;
    partial: number;
    failed: number;
    skipped: number;
  };
  jobs: {
    normalizedRowsOnCompleteBoards: number;
    confirmedUs: number;
    unknown: number;
    excludedNonUs: number;
    heldUnknowns: number;
  };
  rawSourceRows: Record<UsState, number> & { total: number };
  duplicates: {
    sourceIds: number;
    sourceUrls: number;
    normalizedIds: number;
    normalizedUrls: number;
  };
  requests: RequestCounters;
  retryAfterBlockedHosts: string[];
  failures: Array<{ boardId: string; provider: string | null; reason: string }>;
  policyNotes: string[];
  outputDirectory: string;
};

export type StagedFeedCollectionOptions = {
  /** Immutable parsed snapshot of the existing complete manifest. */
  manifestSnapshot: unknown;
  /** Parent directory for evidence; the run-key directory must not exist. */
  outputDirectory: string;
  runKey: string;
  deadlineMs: number;
  maxRequests: number;
  maxResponseBytes: number;
  maxTotalBytes?: number;
  requestTimeoutMs?: number;
  receiptsDirectory?: string;
  /** Supplying a fake fetcher is the offline-test seam. */
  fetcher?: typeof fetch;
  /** Required to use global fetch; the CLI sets this only for --live. */
  live?: boolean;
  signal?: AbortSignal;
  clock?: Clock;
  monotonicNow?: () => number;
  sleep?: Sleep;
};

export type StagedFeedCollectionResult = {
  runDirectory: string;
  summary: StagedCollectionSummary;
};

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const DEFAULT_RECEIPTS_DIRECTORY = join(manifestRoot, "receipts");
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const HARD_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const HARD_MAX_REQUESTS = 200;
const HARD_MAX_DEADLINE_MS = 20 * 60 * 1000;
const ROBOTS_MAX_BYTES = 250_000;
const PUBLIC_REMOTE_COUNTRIES = new Set(["", "global", "worldwide", "anywhere", "remote"]);
const US_COUNTRIES = new Set(["us", "usa", "u.s.", "united states", "united states of america"]);
const KNOWN_NON_US_COUNTRY = /\b(?:argentina|australia|austria|belgium|brazil|bulgaria|canada|china|colombia|croatia|cyprus|czechia|denmark|egypt|estonia|finland|france|germany|greece|hong kong|hungary|india|indonesia|ireland|israel|italy|japan|kenya|latvia|lithuania|luxembourg|malaysia|mexico|netherlands|new zealand|nigeria|norway|pakistan|peru|philippines|poland|portugal|romania|serbia|singapore|slovakia|slovenia|south africa|south korea|spain|sweden|switzerland|taiwan|thailand|turkey|ukraine|united arab emirates|united kingdom|vietnam)\b/i;
const HOST_LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".test", ".invalid", ".example"];

class CollectionBudgetError extends Error {
  constructor(public reason: "request_budget_exhausted" | "response_byte_budget_exhausted" | "deadline_exceeded") {
    super(reason);
    this.name = "CollectionBudgetError";
  }
}

class GuardError extends Error {
  constructor(public reason: string) {
    super(reason);
    this.name = "GuardError";
  }
}

const object = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const isoNow = (clock: Clock) => {
  const value = clock();
  if (!Number.isFinite(value.valueOf())) throw new Error("The injected collection clock returned an invalid date.");
  return value.toISOString();
};
const recordKey = (provider: string, boardId: string, externalId: string) =>
  `${provider.toLowerCase()}:${boardId.toLowerCase()}:${externalId}`;
const within = (candidate: string, parent: string) =>
  candidate === parent || candidate.startsWith(`${parent}${sep}`);

function validateOptions(options: StagedFeedCollectionOptions) {
  if (!options || typeof options !== "object") throw new Error("Collection options are required.");
  if (!Array.isArray(options.manifestSnapshot)) throw new Error("manifestSnapshot must be a complete manifest array.");
  if (!Number.isInteger(options.deadlineMs) || options.deadlineMs < 1 || options.deadlineMs > HARD_MAX_DEADLINE_MS) {
    throw new Error(`deadlineMs must be an integer from 1 through ${HARD_MAX_DEADLINE_MS}.`);
  }
  if (!Number.isInteger(options.maxRequests) || options.maxRequests < 1 || options.maxRequests > HARD_MAX_REQUESTS) {
    throw new Error(`maxRequests must be an integer from 1 through ${HARD_MAX_REQUESTS}.`);
  }
  if (!Number.isInteger(options.maxResponseBytes) || options.maxResponseBytes < 1 || options.maxResponseBytes > HARD_MAX_RESPONSE_BYTES) {
    throw new Error(`maxResponseBytes must be an integer from 1 through ${HARD_MAX_RESPONSE_BYTES}.`);
  }
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  if (!Number.isInteger(maxTotalBytes) || maxTotalBytes < 1 || maxTotalBytes > DEFAULT_MAX_TOTAL_BYTES) {
    throw new Error(`maxTotalBytes must be an integer from 1 through ${DEFAULT_MAX_TOTAL_BYTES}.`);
  }
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 60_000) {
    throw new Error("requestTimeoutMs must be an integer from 1 through 60000.");
  }
  if (typeof options.outputDirectory !== "string" || !options.outputDirectory.trim()) {
    throw new Error("outputDirectory is required.");
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(options.runKey) || options.runKey === "." || options.runKey === "..") {
    throw new Error("runKey must be 1-80 safe filename characters and may not be a dot path.");
  }
  return { maxTotalBytes, requestTimeoutMs };
}

function cloneManifestSnapshot(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    throw new Error("manifestSnapshot must contain JSON-compatible manifest data.");
  }
}

export function validateStagedManifest(snapshot: unknown, receiptsDirectory = DEFAULT_RECEIPTS_DIRECTORY) {
  const verdict = validateManifest(snapshot, { receiptsDir: receiptsDirectory });
  if (verdict.errors.length) {
    const detail = verdict.errors.slice(0, 8).join("; ");
    const remaining = verdict.errors.length > 8 ? `; and ${verdict.errors.length - 8} more` : "";
    throw new Error(`Complete manifest validation failed before collection: ${detail}${remaining}`);
  }
  const parsed = parseManifest(snapshot);
  return { parsed, counts: verdict.counts };
}

function closestRealPath(path: string) {
  let cursor = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  return resolve(realpathSync(cursor), ...suffix);
}

function protectedRepositoryRoots() {
  const roots = new Set<string>([closestRealPath(REPO_ROOT)]);
  try {
    const listing = execFileSync("git", ["-C", REPO_ROOT, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of listing.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) roots.add(closestRealPath(line.slice("worktree ".length)));
    }
  } catch {
    // The source tree remains protected if git is unavailable; deployments can
    // add their separately shared production directory with the environment guard.
  }
  const shared = process.env.GJI_SHARED_PRODUCTION_DIR;
  if (shared?.trim()) roots.add(closestRealPath(shared));
  return [...roots];
}

function prepareOutputPaths(outputDirectory: string, runKey: string) {
  const outputRoot = closestRealPath(resolve(outputDirectory));
  const runDirectory = resolve(outputRoot, runKey);
  const realRunDirectory = closestRealPath(runDirectory);
  const protectedRoots = protectedRepositoryRoots();
  for (const root of protectedRoots) {
    if (within(outputRoot, root) || within(realRunDirectory, root)) {
      throw new Error(`Evidence output must be outside protected repository/production paths: ${root}`);
    }
  }
  try {
    lstatSync(runDirectory);
    throw new Error(`Run output already exists; resume is disabled: ${runDirectory}`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Run output already exists")) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { outputRoot, runDirectory };
}

function loadForbiddenHostSet() {
  const fixturePath = new URL("../../tests/fixtures/forbidden-hosts.json", import.meta.url);
  let parsed: { hosts?: unknown };
  try {
    parsed = JSON.parse(readFileSync(fixturePath, "utf8")) as { hosts?: unknown };
  } catch {
    throw new Error("The required forbidden-host fixture could not be read.");
  }
  const hosts = Array.isArray(parsed.hosts)
    ? parsed.hosts.filter((host): host is string => typeof host === "string" && Boolean(host.trim()))
    : [];
  if (!hosts.length) throw new Error("The forbidden-host fixture contains no host entries.");
  return new Set(hosts.map((host) => host.toLowerCase().replace(/\.$/, "")));
}

function isPrivateIpv4(address: string) {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 88 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0) || a >= 224;
}

function isPrivateIpv6(address: string) {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") ||
      value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") ||
      value.startsWith("feb") || value.startsWith("ff") || value.startsWith("2001:db8:")) return true;
  const mapped = value.match(/^(?:::ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return isPrivateIpv4(mapped[1]);
  // Public IPv6 unicast space is 2000::/3; reject all other address classes.
  return !/^2[0-9a-f]{3}:/i.test(value);
}

function assertSafePublicHttpsUrl(value: string, forbiddenHosts: ReadonlySet<string>, robots = false) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new GuardError("invalid_url");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new GuardError("unsafe_url_scheme_or_authority");
  }
  if (url.hash) throw new GuardError("url_fragment_not_permitted");
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const ipVersion = isIP(hostname);
  if (
    !hostname ||
    (ipVersion === 4 && isPrivateIpv4(hostname)) ||
    (ipVersion === 6 && isPrivateIpv6(hostname)) ||
    (!ipVersion && (!hostname.includes(".") || HOST_LOCAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))))
  ) throw new GuardError("local_or_private_host_denied");
  for (const forbidden of forbiddenHosts) {
    if (hostname === forbidden || hostname.endsWith(`.${forbidden}`)) {
      throw new GuardError("forbidden_host_denied");
    }
  }
  if (robots && (url.pathname !== "/robots.txt" || url.search)) {
    throw new GuardError("robots_url_must_be_exact_robots_txt");
  }
  return url;
}

function hostIntervalMs(board: ApprovedManifestBoard) {
  const rate = board.rate_limit?.max_rps;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return 2_000;
  return Math.max(2_000, Math.ceil(1_000 / rate));
}

function buildHostIntervals(boards: ApprovedManifestBoard[], forbiddenHosts: ReadonlySet<string>) {
  const intervals = new Map<string, number>();
  for (const board of boards) {
    if (board.provider === "structured") continue;
    let endpoint: URL;
    try {
      endpoint = assertSafePublicHttpsUrl(canonicalEndpoint(board.provider, board.board_id), forbiddenHosts);
    } catch {
      continue;
    }
    const robotsRaw = text(board.permission?.robots_url);
    let robotsHost = "";
    try {
      robotsHost = assertSafePublicHttpsUrl(robotsRaw, forbiddenHosts, true).hostname;
    } catch {
      // The board will receive a preflight failure; do not infer permission.
    }
    const interval = hostIntervalMs(board);
    for (const host of [endpoint.hostname, robotsHost].filter(Boolean)) {
      intervals.set(host, Math.max(intervals.get(host) ?? 0, interval));
    }
  }
  return intervals;
}

class HostPacer {
  private queues = new Map<string, Promise<void>>();
  private nextAt = new Map<string, number>();

  constructor(
    private intervals: ReadonlyMap<string, number>,
    private now: () => number,
    private sleep: Sleep,
    private deadlineAt: number,
    private signal: AbortSignal
  ) {}

  async wait(hostname: string) {
    let release: () => void = () => undefined;
    const previous = this.queues.get(hostname) ?? Promise.resolve();
    const queued = new Promise<void>((resolveQueue) => { release = resolveQueue; });
    this.queues.set(hostname, queued);
    await previous;
    try {
      if (this.signal.aborted) throw this.signal.reason ?? new Error("collection_aborted");
      const now = this.now();
      const waitMs = Math.max(0, (this.nextAt.get(hostname) ?? now) - now);
      const remaining = this.deadlineAt - now;
      if (remaining <= 0 || waitMs >= remaining) throw new CollectionBudgetError("deadline_exceeded");
      if (waitMs > 0) {
        await this.sleep(waitMs);
        if (this.signal.aborted) throw this.signal.reason ?? new Error("collection_aborted");
      }
      if (this.now() >= this.deadlineAt) throw new CollectionBudgetError("deadline_exceeded");
      const interval = this.intervals.get(hostname) ?? 2_000;
      this.nextAt.set(hostname, this.now() + interval);
    } finally {
      release();
      if (this.queues.get(hostname) === queued) this.queues.delete(hostname);
    }
  }
}

function retryAfterMilliseconds(value: string | null, clock: Clock) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - clock().valueOf()) : null;
}

function requestUrl(input: HeaderInput) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function requestMethod(input: HeaderInput, init?: RequestInit) {
  return (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
}

function safeFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/https?:\/\/\S+/g, "[url]").slice(0, 500);
}

function directCountryValues(provider: string, raw: JsonRecord) {
  const values: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 5 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    for (const [key, nested] of Object.entries(value as JsonRecord)) {
      if (["country", "countrycode", "country_code", "addresscountry"].includes(key.toLowerCase())) {
        if (typeof nested === "string" && nested.trim()) values.push(nested.trim());
      }
      if (key.toLowerCase() !== "description" && key.toLowerCase() !== "descriptionplain") {
        visit(nested, depth + 1);
      }
    }
  };
  visit(raw, 0);
  if (provider === "personio") {
    const countryMatch = text(raw.office).match(/(?:,|\s)\s*([A-Za-z][A-Za-z ]{2,})$/);
    if (countryMatch) values.push(countryMatch[1].trim());
  }
  return [...new Set(values)];
}

function rowLocation(provider: string, raw: JsonRecord) {
  const joinParts = (values: unknown[]) => [...new Set(values.map(text).filter(Boolean))].join(", ");
  if (provider === "ashby") {
    const location = raw.location;
    return typeof location === "string" ? location : joinParts([object(location).name, object(location).location]);
  }
  if (provider === "greenhouse") return text(object(raw.location).name);
  if (provider === "lever") return text(object(raw.categories).location);
  if (provider === "workable") {
    const locations = [object(raw.location), ...array(raw.locations).map(object)];
    return joinParts(locations.flatMap((location) => [
      location.location_str,
      location.city,
      location.region,
      location.state,
      location.country,
    ]));
  }
  if (provider === "recruitee") {
    const locations = array(raw.locations).map(object);
    const values = locations.flatMap((location) => [location.name, location.city, location.state, location.country]);
    return joinParts(values.length ? values : [raw.location, raw.city, raw.state_name, raw.country]);
  }
  if (provider === "smartrecruiters") {
    const location = object(raw.location);
    return joinParts([location.fullLocation, location.city, location.region, location.country]);
  }
  return text(raw.office);
}

const sourceId = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? String(value) : text(value);

function rowIdentity(provider: string, raw: JsonRecord, boardId: string) {
  let externalId: string | null = null;
  let canonicalUrl: string | null = null;
  if (provider === "ashby" || provider === "greenhouse" || provider === "lever") {
    externalId = sourceId(raw.id) || null;
    canonicalUrl = text(provider === "ashby" ? raw.jobUrl : provider === "greenhouse" ? raw.absolute_url : raw.hostedUrl || raw.applyUrl) || null;
  } else if (provider === "workable") {
    externalId = sourceId(raw.shortcode) || sourceId(raw.id) || null;
    canonicalUrl = text(raw.url || raw.shortlink) || null;
  } else if (provider === "recruitee") {
    externalId = sourceId(raw.id) || sourceId(raw.guid) || null;
    canonicalUrl = text(raw.careers_url) || null;
  } else if (provider === "smartrecruiters") {
    externalId = sourceId(raw.id) || null;
    canonicalUrl = text(raw.ref) || null;
  } else if (provider === "personio") {
    externalId = sourceId(raw.id) || null;
    canonicalUrl = externalId ? `https://${boardId}/job/${encodeURIComponent(externalId)}?language=en` : null;
  }
  return { externalId, canonicalUrl };
}

function classifyRawGeography(provider: string, raw: JsonRecord, location: string) {
  const countries = directCountryValues(provider, raw).map((value) => value.trim().toLowerCase());
  if (countries.some((value) => US_COUNTRIES.has(value))) return "confirmed_us" as const;
  if (/\b(?:united states|united states of america|usa|u\.s\.)\b|remote\s*[-/(]\s*us\b/i.test(location)) {
    return "confirmed_us" as const;
  }
  const explicitNonUs = countries.some((value) => !US_COUNTRIES.has(value) && !PUBLIC_REMOTE_COUNTRIES.has(value));
  if (explicitNonUs || KNOWN_NON_US_COUNTRY.test(location)) return "excluded_non_us" as const;
  return "unknown" as const;
}

function recordsForPayload(provider: string, payload: unknown, boardId: string) {
  let rows: Array<{ raw: JsonRecord; externalId: string | null; canonicalUrl: string | null; location: string; country: string; usState: UsState }> = [];
  if (provider === "personio") {
    if (typeof payload !== "string") return rows;
    try {
      rows = parsePersonioPositions(payload).map((position) => {
        const raw = position as unknown as JsonRecord;
        const location = rowLocation(provider, raw);
        const identity = rowIdentity(provider, raw, boardId);
        return { raw, ...identity, location, country: directCountryValues(provider, raw).join("; "), usState: classifyRawGeography(provider, raw, location) };
      });
    } catch {
      return [];
    }
    return rows;
  }
  const root = object(payload);
  let rawRows: unknown[] = [];
  if (provider === "lever") rawRows = array(payload);
  else if (provider === "recruitee") rawRows = array(root.offers);
  else if (provider === "workable") rawRows = Array.isArray(root.jobs) ? root.jobs : array(root.results);
  else rawRows = array(root.jobs);
  return rawRows.map((value) => {
    const raw = object(value);
    const location = rowLocation(provider, raw);
    const identity = rowIdentity(provider, raw, boardId);
    return {
      raw,
      ...identity,
      location,
      country: directCountryValues(provider, raw).join("; "),
      usState: classifyRawGeography(provider, raw, location),
    };
  });
}

function addRawRows(
  metrics: BoardMetrics,
  provider: string,
  payload: unknown,
  boardId: string,
  clock: Clock
) {
  const extracted = recordsForPayload(provider, payload, boardId);
  for (const row of extracted) {
    metrics.rawRows.push({
      rawRowIndex: metrics.rawRows.length,
      externalId: row.externalId,
      canonicalUrl: row.canonicalUrl,
      location: row.location,
      country: row.country,
      usState: row.usState,
      observedAt: isoNow(clock),
    });
  }
}

function smartRecruitersListRequest(url: URL, boardId: string) {
  const base = `/v1/companies/${encodeURIComponent(boardId)}/postings`;
  if (url.pathname !== base) return null;
  const keys = [...url.searchParams.keys()].sort();
  if (keys.length !== 2 || keys[0] !== "limit" || keys[1] !== "offset" ||
      url.searchParams.getAll("limit").length !== 1 || url.searchParams.getAll("offset").length !== 1 ||
      url.searchParams.get("limit") !== "100") return null;
  const offset = Number(url.searchParams.get("offset"));
  return Number.isInteger(offset) && offset >= 0 && offset <= 2_000 ? offset : null;
}

function makeBoardRequestGuard(input: {
  board: ApprovedManifestBoard;
  endpoint: URL;
  robotsUrl: URL;
  forbiddenHosts: ReadonlySet<string>;
  pacer: HostPacer;
  options: StagedFeedCollectionOptions;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  maxTotalBytes: number;
  deadlineAt: number;
  runSignal: AbortSignal;
  counters: RequestCounters;
  boardMetrics: BoardMetrics;
  robotsCache: Map<string, string>;
  blockedHosts: Set<string>;
  clock: Clock;
  monotonicNow: () => number;
}) {
  const {
    board, endpoint, robotsUrl, forbiddenHosts, pacer, options, requestTimeoutMs,
    maxResponseBytes, maxTotalBytes, deadlineAt, runSignal, counters,
    boardMetrics, robotsCache, blockedHosts, clock, monotonicNow,
  } = input;
  const provider = board.provider;
  const boardId = board.board_id;
  const basePath = provider === "smartrecruiters"
    ? `/v1/companies/${encodeURIComponent(boardId)}/postings`
    : "";
  const rawIds = new Set<string>();
  const detailRequested = new Set<string>();
  let nextSmartOffset = 0;
  let robotsText: string | null = robotsCache.get(robotsUrl.href) ?? null;
  let stoppedHosts = new Set<string>();
  let lastFailure: string | null = null;

  const permittedCanonicalPath = (url: URL) => {
    if (provider !== "smartrecruiters") return url.href === endpoint.href ? "detail" : false;
    const offset = smartRecruitersListRequest(url, boardId);
    if (offset !== null && offset === nextSmartOffset) return "list" as const;
    if (!url.pathname.startsWith(`${basePath}/`) || url.search) return false;
    const encodedId = url.pathname.slice(basePath.length + 1);
    let id: string;
    try { id = decodeURIComponent(encodedId); } catch { return false; }
    if (!rawIds.has(id) || encodeURIComponent(id) !== encodedId || detailRequested.has(id)) return false;
    detailRequested.add(id);
    return "detail" as const;
  };

  const checkBudget = () => {
    if (runSignal.aborted) throw runSignal.reason ?? new Error("collection_aborted");
    if (monotonicNow() >= deadlineAt) throw new CollectionBudgetError("deadline_exceeded");
    if (counters.httpRequests >= options.maxRequests) throw new CollectionBudgetError("request_budget_exhausted");
    if (counters.responseBytes >= maxTotalBytes) throw new CollectionBudgetError("response_byte_budget_exhausted");
  };

  const captureResponse = async (response: Response, perResponseLimit: number) => {
    const remaining = maxTotalBytes - counters.responseBytes;
    const limit = Math.min(perResponseLimit, remaining);
    const declaredText = response.headers.get("content-length");
    const declared = declaredText && /^\d+$/.test(declaredText) ? Number(declaredText) : null;
    if (declared !== null && declared > limit) {
      counters.oversizedResponses += 1;
      await response.body?.cancel().catch(() => undefined);
      throw new GuardError(declared > remaining ? "response_byte_budget_exhausted" : "response_too_large");
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (reader) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.byteLength;
        counters.responseBytes += next.value.byteLength;
        boardMetrics.responseBytes += next.value.byteLength;
        if (bytes > perResponseLimit || counters.responseBytes > maxTotalBytes) {
          counters.oversizedResponses += 1;
          await reader.cancel().catch(() => undefined);
          throw new GuardError(counters.responseBytes > maxTotalBytes
            ? "response_byte_budget_exhausted"
            : "response_too_large");
        }
        chunks.push(next.value);
      }
    } finally {
      reader?.releaseLock();
    }
    const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    const content = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("transfer-encoding");
    if (body.byteLength) headers.set("content-length", String(body.byteLength));
    return { response: new Response(body.byteLength ? content : null, { status: response.status, statusText: response.statusText, headers }), body: content };
  };

  const observePayload = (url: URL, bytes: Uint8Array) => {
    try {
      if (provider === "smartrecruiters" && url.pathname === basePath) {
        const payload = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        const root = object(payload);
        const content = array(root.content);
        const offset = Number(root.offset);
        for (const item of content) {
          const raw = object(item);
          const identity = rowIdentity(provider, raw, boardId);
          const location = rowLocation(provider, raw);
          const row: RawInventoryRow = {
            rawRowIndex: boardMetrics.rawRows.length,
            externalId: identity.externalId,
            canonicalUrl: identity.canonicalUrl,
            location,
            country: directCountryValues(provider, raw).join("; "),
            usState: classifyRawGeography(provider, raw, location),
            observedAt: isoNow(clock),
          };
          boardMetrics.rawRows.push(row);
          if (row.externalId) rawIds.add(row.externalId);
        }
        if (Number.isInteger(offset)) nextSmartOffset = offset + content.length;
      } else if (url.href === endpoint.href) {
        const payload = provider === "personio"
          ? new TextDecoder().decode(bytes)
          : JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        addRawRows(boardMetrics, provider, payload, boardId, clock);
      }
    } catch {
      // The canonical adapter remains authoritative about payload completeness.
    }
  };

  const performFetch: typeof fetch = async (requestInput, init) => {
    const rawUrl = requestUrl(requestInput as HeaderInput);
    let url: URL;
    try { url = new URL(rawUrl); } catch { throw new GuardError("invalid_url"); }
    const method = requestMethod(requestInput as HeaderInput, init);
    if (method !== "GET" || init?.body) throw new GuardError("only_get_requests_permitted");
    const isRobots = url.href === robotsUrl.href;
    assertSafePublicHttpsUrl(url.href, forbiddenHosts, isRobots);

    let kind: "robots" | "list" | "detail" | false = false;
    if (isRobots) {
      if (robotsText !== null) throw new GuardError("unexpected_duplicate_robots_request");
      kind = "robots";
    } else {
      const allowed = permittedCanonicalPath(url);
      if (allowed === false) throw new GuardError("request_outside_canonical_feed_scope");
      kind = allowed;
      if (robotsText === null) throw new GuardError("robots_unavailable_or_not_checked");
      const path = `${url.pathname}${url.search}`;
      if (!robotsAllows(robotsText, path, CANONICAL_VERIFIER_USER_AGENT)) {
        stoppedHosts.add(url.hostname);
        throw new GuardError("robots_policy_disallows_path");
      }
    }

    if (blockedHosts.has(url.hostname)) throw new GuardError("host_blocked_after_429");
    if (stoppedHosts.has(url.hostname)) throw new GuardError("host_stopped_after_request_failure");
    checkBudget();
    await pacer.wait(url.hostname);
    checkBudget();
    if (blockedHosts.has(url.hostname)) throw new GuardError("host_blocked_after_429");
    if (stoppedHosts.has(url.hostname)) throw new GuardError("host_stopped_after_request_failure");

    const requestRemaining = Math.max(1, Math.floor(deadlineAt - monotonicNow()));
    const signal = AbortSignal.any([
      runSignal,
      AbortSignal.timeout(Math.min(requestTimeoutMs, requestRemaining)),
    ]);
    counters.httpRequests += 1;
    boardMetrics.requests += 1;
    let response: Response;
    try {
      // Adapter-owned timeout signals begin before the shared host queue. They
      // are replaced here so paced SmartRecruiters details get a fresh bounded
      // timeout when the actual HTTP request starts.
      response = await (options.fetcher ?? fetch)(url.href, {
        ...init,
        method: "GET",
        redirect: "manual",
        signal,
      });
    } catch (error) {
      counters.failedRequests += 1;
      boardMetrics.failedRequests += 1;
      stoppedHosts.add(url.hostname);
      throw error;
    }
    counters.statusCodes[String(response.status)] = (counters.statusCodes[String(response.status)] ?? 0) + 1;
    if (response.status >= 300 && response.status < 400) {
      counters.failedRequests += 1;
      counters.redirectsDenied += 1;
      boardMetrics.failedRequests += 1;
      stoppedHosts.add(url.hostname);
      await response.body?.cancel().catch(() => undefined);
      throw new GuardError("redirect_denied");
    }
    if (response.status === 429) {
      blockedHosts.add(url.hostname);
      boardMetrics.retryAfterMs = retryAfterMilliseconds(response.headers.get("retry-after"), clock);
    }
    if (!response.ok) stoppedHosts.add(url.hostname);

    const responseLimit = kind === "robots" ? Math.min(maxResponseBytes, ROBOTS_MAX_BYTES) : maxResponseBytes;
    let captured: { response: Response; body: Uint8Array };
    try {
      captured = await captureResponse(response, responseLimit);
    } catch (error) {
      counters.failedRequests += 1;
      boardMetrics.failedRequests += 1;
      if (error instanceof GuardError && error.reason === "response_byte_budget_exhausted") {
        stoppedHosts.add(url.hostname);
      }
      throw error;
    }
    if (captured.response.ok) {
      counters.successfulRequests += 1;
      boardMetrics.successfulRequests += 1;
    } else {
      counters.failedRequests += 1;
      boardMetrics.failedRequests += 1;
      lastFailure = `upstream_http_${captured.response.status}`;
    }
    if (!captured.response.ok) {
      return new Response("staged_non_retryable_http_failure", {
        status: 400,
        headers: { "x-staged-upstream-status": String(captured.response.status) },
      });
    }
    if (kind === "robots" && captured.response.ok) {
      robotsText = new TextDecoder().decode(captured.body);
      robotsCache.set(robotsUrl.href, robotsText);
    } else if (kind !== "robots" && captured.response.ok) {
      observePayload(url, captured.body);
      if (provider === "smartrecruiters" && kind === "list") {
        const payload = (() => {
          try { return object(JSON.parse(new TextDecoder().decode(captured.body))); } catch { return {}; }
        })();
        const total = Number(payload.totalFound);
        if (Number.isInteger(total) && total >= 0 && total <= 2_000) {
          for (const item of array(payload.content)) {
            const id = text(object(item).id);
            if (id) rawIds.add(id);
          }
        }
      }
    }
    return captured.response;
  };

  const guardedFetch: typeof fetch = async (requestInput, init) => {
    const requestsBefore = boardMetrics.requests;
    try {
      return await performFetch(requestInput, init);
    } catch (error) {
      if (boardMetrics.requests === requestsBefore) {
        counters.blockedRequests += 1;
        boardMetrics.blockedAttempts += 1;
      }
      lastFailure = error instanceof GuardError || error instanceof CollectionBudgetError
        ? error.reason
        : safeFailure(error);
      return new Response("staged_guard_or_request_failure", {
        status: 400,
        headers: { "x-staged-guard-reason": lastFailure },
      });
    }
  };

  return {
    fetcher: guardedFetch,
    get robotsText() { return robotsText; },
    get cachedRobots() { return robotsCache.has(robotsUrl.href) && robotsText !== null; },
    metrics: boardMetrics,
    get rawRows() { return boardMetrics.rawRows; },
    get stoppedHosts() { return stoppedHosts; },
    get nextSmartOffset() { return nextSmartOffset; },
    get lastFailure() { return lastFailure; },
  };
}

function emptyGeography(): Record<UsState, number> {
  return { confirmed_us: 0, unknown: 0, excluded_non_us: 0 };
}

function countGeography(rows: Array<{ usState: UsState }>) {
  const counts = emptyGeography();
  for (const row of rows) counts[row.usState] += 1;
  return counts;
}

function writeJson(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  renameSync(temporary, path);
}

function newBoardReceipt(
  index: number,
  board: ManifestBoard,
  status: BoardStatus,
  finishedAt: string,
  reason: string | null,
  metrics?: BoardMetrics,
  requested = false,
  startedAt: string | null = null,
  normalizedJobs: NormalizedJob[] = [],
  normalizedStates: UsState[] = [],
  duplicates: Partial<Pick<BoardReceipt, "duplicateSourceIds" | "duplicateSourceUrls" | "duplicateNormalizedIds" | "duplicateNormalizedUrls">> = {},
  robots: BoardReceipt["robots"] = { url: text(board.permission?.robots_url) || null, result: "not_checked", cached: false },
  failure: string | null = null
): BoardReceipt {
  const rawRows = metrics?.rawRows ?? [];
  const stateRows = normalizedJobs.map((_, jobIndex) => ({ usState: normalizedStates[jobIndex] ?? "unknown" as const }));
  return {
    boardIndex: index,
    employer: board.employer,
    provider: board.provider,
    boardId: board.board_id,
    reviewStatus: board.review_status,
    permissionStatus: text(board.permission?.access_mode) || null,
    redistribution: board.redistribution ?? null,
    status,
    complete: status === "complete",
    requested,
    reason,
    startedAt,
    finishedAt,
    requests: metrics?.requests ?? 0,
    successfulRequests: metrics?.successfulRequests ?? 0,
    failedRequests: metrics?.failedRequests ?? 0,
    responseBytes: metrics?.responseBytes ?? 0,
    rawSourceRowCount: rawRows.length,
    normalizedJobCount: status === "complete" ? normalizedJobs.length : 0,
    rawGeography: countGeography(rawRows),
    normalizedGeography: countGeography(stateRows),
    heldUnknownCount: status === "complete" ? stateRows.filter((row) => row.usState === "unknown").length : 0,
    duplicateSourceIds: duplicates.duplicateSourceIds ?? 0,
    duplicateSourceUrls: duplicates.duplicateSourceUrls ?? 0,
    duplicateNormalizedIds: duplicates.duplicateNormalizedIds ?? 0,
    duplicateNormalizedUrls: duplicates.duplicateNormalizedUrls ?? 0,
    robots,
    retryAfterMs: metrics?.retryAfterMs ?? null,
    failure,
  };
}

function deriveNormalizedStates(jobs: NormalizedJob[], rawRows: RawInventoryRow[]) {
  const byId = new Map<string, UsState>();
  for (const row of rawRows) {
    if (row.externalId && !byId.has(row.externalId)) byId.set(row.externalId, row.usState);
  }
  return jobs.map((job) => byId.get(job.externalId) ?? "unknown");
}

function duplicateCounts(
  provider: string,
  boardId: string,
  rawRows: RawInventoryRow[],
  jobs: NormalizedJob[],
  globalIds: Set<string>,
  globalUrls: Set<string>
) {
  const rawIds = new Set<string>();
  const rawUrls = new Set<string>();
  let duplicateSourceIds = 0;
  let duplicateSourceUrls = 0;
  let duplicateNormalizedIds = 0;
  let duplicateNormalizedUrls = 0;
  for (const row of rawRows) {
    if (row.externalId) {
      const key = recordKey(provider, boardId, row.externalId);
      if (rawIds.has(key)) duplicateSourceIds += 1;
      rawIds.add(key);
    }
    if (row.canonicalUrl) {
      if (rawUrls.has(row.canonicalUrl)) duplicateSourceUrls += 1;
      rawUrls.add(row.canonicalUrl);
    }
  }
  for (const job of jobs) {
    const key = recordKey(provider, boardId, job.externalId);
    if (globalIds.has(key)) duplicateNormalizedIds += 1;
    globalIds.add(key);
    const url = job.canonicalUrl;
    if (globalUrls.has(url)) duplicateNormalizedUrls += 1;
    globalUrls.add(url);
  }
  return { duplicateSourceIds, duplicateSourceUrls, duplicateNormalizedIds, duplicateNormalizedUrls };
}

function writeRawInventory(path: string, board: ApprovedManifestBoard, rows: RawInventoryRow[]) {
  if (!rows.length) return;
  const lines = rows.map((row) => JSON.stringify({
    employer: board.employer,
    provider: board.provider,
    boardId: board.board_id,
    externalId: row.externalId,
    canonicalUrl: row.canonicalUrl,
    rawRowIndex: row.rawRowIndex,
    usState: row.usState,
    observedAt: row.observedAt,
    permissionStatus: board.permission?.access_mode ?? null,
    redistribution: board.redistribution ?? null,
  })).join("\n");
  appendFileSync(path, `${lines}\n`);
}

function writeNormalizedJobs(path: string, board: ApprovedManifestBoard, jobs: NormalizedJob[], states: UsState[], observedAt: string) {
  if (!jobs.length) return;
  const lines = jobs.map((job, index) => JSON.stringify({
    title: job.title,
    employer: board.employer,
    provider: board.provider,
    boardId: board.board_id,
    externalId: job.externalId,
    canonicalUrl: job.canonicalUrl,
    location: job.location,
    remoteStatus: job.remoteStatus,
    usState: states[index] ?? "unknown",
    observedAt,
    permissionStatus: board.permission?.access_mode ?? null,
    redistribution: board.redistribution ?? null,
    publicationAdmitted: false,
  })).join("\n");
  appendFileSync(path, `${lines}\n`);
}

function countSummaryBoards(receipts: BoardReceipt[]) {
  return {
    requested: receipts.filter((receipt) => receipt.requested).length,
    successful: receipts.filter((receipt) => receipt.status === "complete").length,
    partial: receipts.filter((receipt) => receipt.status === "partial").length,
    failed: receipts.filter((receipt) => receipt.status === "failed").length,
    skipped: receipts.filter((receipt) => receipt.status === "skipped").length,
  };
}

function makeSummary(input: {
  runKey: string;
  startedAt: string;
  finishedAt: string;
  manifestEntries: number;
  approvedPublicFeedBoards: number;
  receipts: BoardReceipt[];
  counters: RequestCounters;
  blockedHosts: Set<string>;
  outputDirectory: string;
  interrupted: boolean;
  fatalFailure: string | null;
}): StagedCollectionSummary {
  const { receipts } = input;
  const rawSourceRows = { ...emptyGeography(), total: 0 };
  const duplicates = { sourceIds: 0, sourceUrls: 0, normalizedIds: 0, normalizedUrls: 0 };
  let completeNormalizedJobs = 0;
  let heldUnknowns = 0;
  for (const receipt of receipts) {
    rawSourceRows.confirmed_us += receipt.rawGeography.confirmed_us;
    rawSourceRows.unknown += receipt.rawGeography.unknown;
    rawSourceRows.excluded_non_us += receipt.rawGeography.excluded_non_us;
    rawSourceRows.total += receipt.rawSourceRowCount;
    completeNormalizedJobs += receipt.normalizedJobCount;
    heldUnknowns += receipt.heldUnknownCount;
    duplicates.sourceIds += receipt.duplicateSourceIds;
    duplicates.sourceUrls += receipt.duplicateSourceUrls;
    duplicates.normalizedIds += receipt.duplicateNormalizedIds;
    duplicates.normalizedUrls += receipt.duplicateNormalizedUrls;
  }
  const normalizedGeography = emptyGeography();
  for (const receipt of receipts) {
    if (receipt.status !== "complete") continue;
    normalizedGeography.confirmed_us += receipt.normalizedGeography.confirmed_us;
    normalizedGeography.unknown += receipt.normalizedGeography.unknown;
    normalizedGeography.excluded_non_us += receipt.normalizedGeography.excluded_non_us;
  }
  const boards = countSummaryBoards(receipts);
  const status: StagedCollectionSummary["status"] = input.interrupted
    ? "interrupted"
    : input.fatalFailure || boards.failed > 0
      ? "failed"
      : boards.partial > 0
        ? "partial"
        : "complete";
  return {
    runKey: input.runKey,
    status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    manifestEntries: input.manifestEntries,
    oldRegistryCohort: {
      manifestBoards: input.manifestEntries,
      approvedPublicFeedBoards: input.approvedPublicFeedBoards,
      completeBoards: boards.successful,
      completeNormalizedJobs,
      observedRawSourceRows: rawSourceRows.total,
    },
    novelUnapprovedCohort: {
      candidateFeeds: null,
      collectedBoards: 0,
      collectedJobs: 0,
      evidenceProvided: false,
      interpretation: "No novel-feed candidate inventory was supplied; null means not measured, not zero net-new sources.",
    },
    boards,
    jobs: {
      normalizedRowsOnCompleteBoards: completeNormalizedJobs,
      confirmedUs: normalizedGeography.confirmed_us,
      unknown: normalizedGeography.unknown,
      excludedNonUs: normalizedGeography.excluded_non_us,
      heldUnknowns,
    },
    rawSourceRows,
    duplicates,
    requests: input.counters,
    retryAfterBlockedHosts: [...input.blockedHosts].sort(),
    failures: receipts.filter((receipt) => receipt.failure).map((receipt) => ({
      boardId: receipt.boardId ?? receipt.employer,
      provider: receipt.provider,
      reason: receipt.failure!,
    })),
    policyNotes: [
      "Only complete, validator-approved public_page entries were eligible; pending and retired entries were recorded as skipped.",
      "A reviewed permission receipt is an admission gate, not a legal conclusion. Robots availability does not create permission.",
      "All rows remain publicationAdmitted=false. metadata_only remains metadata_only and no description or summary was persisted.",
      "Normalized rows inherit legacy isUsEligible behavior; raw source rows are separately classified, and bare/global remote rows remain strict-US unknown unless explicit US evidence exists.",
      "No source absent from the manifest was fetched or counted as a job; novel-unapproved inventory was not supplied and is not measured.",
    ],
    outputDirectory: input.outputDirectory,
  };
}

export async function runStagedFeedCollection(options: StagedFeedCollectionOptions): Promise<StagedFeedCollectionResult> {
  const limits = validateOptions(options);
  const snapshot = cloneManifestSnapshot(options.manifestSnapshot);
  const { parsed: manifestEntries } = validateStagedManifest(snapshot, options.receiptsDirectory ?? DEFAULT_RECEIPTS_DIRECTORY);
  const selection = selectApprovedBoards(manifestEntries);
  const approvedPublicFeedBoards = selection.approved.filter((board) =>
    board.permission?.access_mode === "public_page" && board.provider !== "structured"
  );
  if (options.live && manifestEntries.some((board) => board.fixture)) {
    throw new Error("Live mode refuses a manifest snapshot containing fixture declarations.");
  }
  const fetcher = options.fetcher ?? (options.live ? fetch : undefined);
  if (!fetcher || (!options.live && options.fetcher === fetch)) {
    throw new Error("A fake fetcher is required for offline runs; global network access requires live: true.");
  }

  const forbiddenHosts = loadForbiddenHostSet();
  const { outputRoot, runDirectory } = prepareOutputPaths(options.outputDirectory, options.runKey);
  const clock = options.clock ?? (() => new Date());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const sleeper = options.sleep ?? (async (milliseconds) => {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds));
  });
  const startedAt = isoNow(clock);
  const startedMono = monotonicNow();
  const deadlineAt = startedMono + options.deadlineMs;
  const deadlineSignal = AbortSignal.timeout(options.deadlineMs);
  const runSignal = options.signal
    ? AbortSignal.any([options.signal, deadlineSignal])
    : deadlineSignal;
  const requestCounters: RequestCounters = {
    httpRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    responseBytes: 0,
    blockedRequests: 0,
    redirectsDenied: 0,
    oversizedResponses: 0,
    statusCodes: {},
  };
  const blockedHosts = new Set<string>();
  const robotsCache = new Map<string, string>();
  const completedReceipts: BoardReceipt[] = [];
  const globalNormalizedIds = new Set<string>();
  const globalNormalizedUrls = new Set<string>();
  const hostIntervals = buildHostIntervals(approvedPublicFeedBoards, forbiddenHosts);
  const pacer = new HostPacer(hostIntervals, monotonicNow, sleeper, deadlineAt, runSignal);
  let interrupted = false;
  let fatalFailure: string | null = null;

  mkdirSync(outputRoot, { recursive: true });
  try {
    mkdirSync(runDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Run output already exists; resume is disabled: ${runDirectory}`);
    }
    throw error;
  }
  mkdirSync(join(runDirectory, "boards"));
  const jobsPath = join(runDirectory, "JOBS.jsonl");
  const rawInventoryPath = join(runDirectory, "RAW-INVENTORY.jsonl");
  writeFileSync(jobsPath, "", { flag: "wx" });
  writeFileSync(rawInventoryPath, "", { flag: "wx" });

  const receiptPath = (index: number) => join(runDirectory, "boards", `${String(index + 1).padStart(4, "0")}.json`);
  const saveReceipt = (receipt: BoardReceipt) => {
    writeJson(receiptPath(receipt.boardIndex), receipt);
    completedReceipts.push(receipt);
  };
  const initialRun = {
    runKey: options.runKey,
    status: "running",
    startedAt,
    finishedAt: null,
    manifestEntries: manifestEntries.length,
    approvedPublicFeedBoards: approvedPublicFeedBoards.length,
    limits: {
      deadlineMs: options.deadlineMs,
      maxRequests: options.maxRequests,
      maxResponseBytes: options.maxResponseBytes,
      maxTotalBytes: limits.maxTotalBytes,
      requestTimeoutMs: limits.requestTimeoutMs,
    },
    permissionAdmissionNote: "Existing complete manifest receipts admit only the staged attempt; they do not establish legal certainty.",
  };
  writeFileSync(join(runDirectory, "RUN.json"), `${JSON.stringify(initialRun, null, 2)}\n`, { flag: "wx" });

  const indexed = manifestEntries.map((board, index) => ({ board, index }));
  const approvedIndexes = new Set(selection.approved.map((board) => manifestEntries.indexOf(board)));
  const preflightPlans = indexed.filter(({ board, index }) => approvedIndexes.has(index)).map(({ board, index }) => {
    let endpoint: URL | null = null;
    let endpointFailure: string | null = null;
    if (board.provider === "structured") endpointFailure = "structured_source_is_not_a_feed_inventory";
    else {
      try {
        endpoint = assertSafePublicHttpsUrl(canonicalEndpoint(board.provider!, board.board_id!), forbiddenHosts);
      } catch (error) {
        endpointFailure = error instanceof GuardError ? error.reason : safeFailure(error);
      }
    }
    return { board: board as ApprovedManifestBoard, index, endpoint, endpointFailure };
  });
  // Cheap, whole-board providers go first; SmartRecruiters retains its complete
  // paginated/list/detail path but cannot consume the budget before cheap feeds.
  preflightPlans.sort((left, right) =>
    Number(left.board.provider === "smartrecruiters") - Number(right.board.provider === "smartrecruiters") ||
    left.index - right.index
  );

  // Pending, retired and approved non-public entries are receipts, not fetches.
  for (const { board, index } of indexed) {
    if (approvedIndexes.has(index)) continue;
    const receipt = newBoardReceipt(index, board, "skipped", isoNow(clock), "not_approved", undefined, false);
    saveReceipt(receipt);
  }
  for (const { board, index } of indexed) {
    if (!approvedIndexes.has(index)) continue;
    if (board.permission?.access_mode === "public_page" && board.provider !== "structured") continue;
    const reason = board.provider === "structured"
      ? "structured_source_is_not_a_feed_inventory"
      : board.permission?.access_mode !== "public_page" ? "access_mode_not_public_page" : "unsupported_feed_scope";
    saveReceipt(newBoardReceipt(index, board, "skipped", isoNow(clock), reason, undefined, false));
  }

  const processBoard = async (plan: typeof preflightPlans[number]) => {
    const { board, index, endpoint, endpointFailure } = plan;
    const boardStartedAt = isoNow(clock);
    const metrics: BoardMetrics = {
      requests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      responseBytes: 0,
      rawRows: [],
      blockedAttempts: 0,
      retryAfterMs: null,
    };
    const robotsRaw = text(board.permission?.robots_url);
    let robotsUrl: URL | null = null;
    try {
      robotsUrl = assertSafePublicHttpsUrl(robotsRaw, forbiddenHosts, true);
    } catch (error) {
      const failure = error instanceof GuardError ? error.reason : safeFailure(error);
      saveReceipt(newBoardReceipt(index, board, "failed", isoNow(clock), "unsafe_or_missing_robots_url", metrics, false, boardStartedAt, [], [], {}, { url: robotsRaw || null, result: "held_unsafe_url", cached: false }, failure));
      return;
    }
    if (!endpoint || endpointFailure) {
      saveReceipt(newBoardReceipt(index, board, "failed", isoNow(clock), "unsafe_or_unavailable_canonical_endpoint", metrics, false, boardStartedAt, [], [], {}, { url: robotsUrl.href, result: "held_unsafe_endpoint", cached: false }, endpointFailure ?? "canonical_endpoint_unavailable"));
      return;
    }
    if (blockedHosts.has(robotsUrl.hostname) || blockedHosts.has(endpoint.hostname)) {
      const blocked = blockedHosts.has(robotsUrl.hostname) ? robotsUrl.hostname : endpoint.hostname;
      saveReceipt(newBoardReceipt(index, board, "skipped", isoNow(clock), `host_blocked_after_429:${blocked}`, metrics, false, boardStartedAt));
      return;
    }
    if (runSignal.aborted || monotonicNow() >= deadlineAt) {
      const reason = options.signal?.aborted ? "interrupted_before_board" : "deadline_before_board";
      if (options.signal?.aborted) interrupted = true;
      saveReceipt(newBoardReceipt(index, board, "partial", isoNow(clock), reason, metrics, false, boardStartedAt));
      return;
    }
    if (requestCounters.httpRequests >= options.maxRequests || requestCounters.responseBytes >= limits.maxTotalBytes) {
      const reason = requestCounters.httpRequests >= options.maxRequests
        ? "request_budget_exhausted_before_board"
        : "response_byte_budget_exhausted_before_board";
      saveReceipt(newBoardReceipt(index, board, "partial", isoNow(clock), reason, metrics, false, boardStartedAt));
      return;
    }

    let requestGuard: ReturnType<typeof makeBoardRequestGuard> | null = null;
    let robotsResult: BoardReceipt["robots"] = { url: robotsUrl.href, result: "not_checked", cached: false };
    let requested = false;
    try {
      requestGuard = makeBoardRequestGuard({
        board,
        endpoint,
        robotsUrl,
        forbiddenHosts,
        pacer,
        options: { ...options, fetcher },
        requestTimeoutMs: limits.requestTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        maxTotalBytes: limits.maxTotalBytes,
        deadlineAt,
        runSignal,
        counters: requestCounters,
        boardMetrics: metrics,
        robotsCache,
        blockedHosts,
        clock,
        monotonicNow,
      });
      const cachedRobots = robotsCache.get(robotsUrl.href);
      let robots = cachedRobots;
      if (robots === undefined) {
        const response = await requestGuard.fetcher(robotsUrl, {
          method: "GET",
          headers: { "User-Agent": CANONICAL_VERIFIER_USER_AGENT, Accept: "text/plain" },
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          const upstreamStatus = response.headers.get("x-staged-upstream-status") ?? String(response.status);
          robotsResult = { url: robotsUrl.href, result: `unavailable_http_${upstreamStatus}`, cached: false };
          throw new GuardError(`robots_unavailable_http_${upstreamStatus}`);
        }
        robots = await response.text();
        robotsResult = { url: robotsUrl.href, result: "available", cached: false };
      } else {
        robotsResult = { url: robotsUrl.href, result: "available_cached", cached: true };
      }
      const path = `${endpoint.pathname}${endpoint.search}`;
      if (!robotsAllows(robots, path, CANONICAL_VERIFIER_USER_AGENT)) {
        robotsResult = { url: robotsUrl.href, result: "disallowed", cached: cachedRobots !== undefined };
        throw new GuardError("robots_policy_disallows_canonical_path");
      }
      requested = true;
      const result = await fetchCanonicalBoard(board.provider, board.board_id, requestGuard.fetcher, limits.requestTimeoutMs);
      if (result.complete !== true) throw new Error("canonical_adapter_did_not_confirm_complete_payload");
      const jobs = result.jobs;
      const states = deriveNormalizedStates(jobs, requestGuard.rawRows);
      const duplicates = duplicateCounts(
        board.provider,
        board.board_id,
        requestGuard.rawRows,
        jobs,
        globalNormalizedIds,
        globalNormalizedUrls
      );
      const observedAt = isoNow(clock);
      const receipt = newBoardReceipt(index, board, "complete", isoNow(clock), null, metrics, requested, boardStartedAt, jobs, states, duplicates, {
        url: robotsUrl.href,
        result: robotsResult.result,
        cached: robotsResult.cached,
      });
      writeRawInventory(rawInventoryPath, board, requestGuard.rawRows);
      writeNormalizedJobs(jobsPath, board, jobs, states, observedAt);
      saveReceipt(receipt);
      return;
    } catch (error) {
      if (options.signal?.aborted) interrupted = true;
      const isBudget = error instanceof CollectionBudgetError ||
        (error instanceof GuardError && error.reason === "response_byte_budget_exhausted");
      if (error instanceof CollectionBudgetError && error.reason === "deadline_exceeded") {
        interrupted = Boolean(options.signal?.aborted);
      }
      const failure = safeFailure(error);
      if (requestGuard?.rawRows.length) writeRawInventory(rawInventoryPath, board, requestGuard.rawRows);
      const reason = requestGuard?.lastFailure ?? (error instanceof GuardError && error.reason.startsWith("robots_")
        ? error.reason
        : error instanceof CollectionBudgetError ? error.reason
          : "canonical_feed_incomplete_or_failed");
      const status: BoardStatus = requested || requestGuard?.rawRows.length
        ? "partial"
        : isBudget ? "partial" : "failed";
      const duplicates = duplicateCounts(
        board.provider,
        board.board_id,
        requestGuard?.rawRows ?? [],
        [],
        globalNormalizedIds,
        globalNormalizedUrls
      );
      saveReceipt(newBoardReceipt(index, board, status, isoNow(clock), reason, metrics, requested, boardStartedAt, [], [], duplicates, {
        url: robotsUrl.href,
        result: robotsResult.result === "not_checked" ? "held_or_failed" : robotsResult.result,
        cached: robotsResult.cached,
      }, failure));
    }
  };

  try {
    for (const plan of preflightPlans) {
      if (completedReceipts.some((receipt) => receipt.boardIndex === plan.index)) continue;
      if (runSignal.aborted || monotonicNow() >= deadlineAt || requestCounters.httpRequests >= options.maxRequests || requestCounters.responseBytes >= limits.maxTotalBytes) {
        if (options.signal?.aborted) interrupted = true;
        const reason = options.signal?.aborted
          ? "interrupted_before_board"
          : monotonicNow() >= deadlineAt
            ? "deadline_before_board"
            : requestCounters.httpRequests >= options.maxRequests
              ? "request_budget_exhausted_before_board"
              : "response_byte_budget_exhausted_before_board";
        saveReceipt(newBoardReceipt(plan.index, plan.board, "partial", isoNow(clock), reason, undefined, false));
        continue;
      }
      await processBoard(plan);
    }
  } catch (error) {
    fatalFailure = safeFailure(error);
  }

  // A handled Ctrl-C/deadline still gets receipts for every manifest row.
  for (const { board, index } of indexed) {
    if (completedReceipts.some((receipt) => receipt.boardIndex === index)) continue;
    const isApprovedFeed = approvedIndexes.has(index) && board.provider !== "structured" && board.permission?.access_mode === "public_page";
    const receipt = newBoardReceipt(
      index,
      board,
      isApprovedFeed ? "partial" : "skipped",
      isoNow(clock),
      isApprovedFeed ? (options.signal?.aborted ? "interrupted_before_board" : "run_ended_before_board") : "not_approved_or_not_a_feed",
      undefined,
      false
    );
    try { saveReceipt(receipt); } catch (error) { fatalFailure ??= safeFailure(error); }
  }

  const finishedAt = isoNow(clock);
  const summary = makeSummary({
    runKey: options.runKey,
    startedAt,
    finishedAt,
    manifestEntries: manifestEntries.length,
    approvedPublicFeedBoards: approvedPublicFeedBoards.length,
    receipts: completedReceipts,
    counters: requestCounters,
    blockedHosts,
    outputDirectory: runDirectory,
    interrupted: interrupted || Boolean(options.signal?.aborted),
    fatalFailure,
  });
  try {
    writeJson(join(runDirectory, "SUMMARY.json"), summary);
    writeJson(join(runDirectory, "RUN.json"), { ...initialRun, status: summary.status, finishedAt, failure: fatalFailure });
  } catch (error) {
    fatalFailure ??= safeFailure(error);
    summary.status = summary.status === "complete" ? "failed" : summary.status;
    summary.failures.push({ boardId: "run-finalization", provider: null, reason: fatalFailure });
    try { writeJson(join(runDirectory, "SUMMARY.json"), summary); } catch { /* best-effort finalization */ }
  }
  return { runDirectory, summary };
}

export type StagedFeedCliOptions = {
  manifestPath: string;
  receiptsDirectory: string;
  outputDirectory: string | null;
  runKey: string | null;
  live: boolean;
  deadlineMs: number;
  maxRequests: number;
  maxResponseBytes: number;
  maxTotalBytes: number;
  requestTimeoutMs: number;
  help: boolean;
};

export function parseStagedFeedCliArgs(argv: string[]): StagedFeedCliOptions {
  const options: StagedFeedCliOptions = {
    manifestPath: join(REPO_ROOT, "manifest/boards.json"),
    receiptsDirectory: join(REPO_ROOT, "manifest/receipts"),
    outputDirectory: null,
    runKey: null,
    live: false,
    deadlineMs: HARD_MAX_DEADLINE_MS,
    maxRequests: HARD_MAX_REQUESTS,
    maxResponseBytes: HARD_MAX_RESPONSE_BYTES,
    maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
    requestTimeoutMs: 15_000,
    help: false,
  };
  const numeric = new Map<string, keyof Pick<StagedFeedCliOptions, "deadlineMs" | "maxRequests" | "maxResponseBytes" | "maxTotalBytes" | "requestTimeoutMs">>([
    ["--deadline-ms", "deadlineMs"],
    ["--max-requests", "maxRequests"],
    ["--max-response-bytes", "maxResponseBytes"],
    ["--max-total-bytes", "maxTotalBytes"],
    ["--request-timeout-ms", "requestTimeoutMs"],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
      index += 1;
      return next;
    };
    if (flag === "--live") options.live = true;
    else if (flag === "--manifest") options.manifestPath = value();
    else if (flag === "--receipts") options.receiptsDirectory = value();
    else if (flag === "--output-dir") options.outputDirectory = value();
    else if (flag === "--run-key") options.runKey = value();
    else if (numeric.has(flag)) {
      const key = numeric.get(flag)!;
      const parsed = Number(value());
      if (!Number.isSafeInteger(parsed)) throw new Error(`${flag} must be an integer.`);
      options[key] = parsed;
    } else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

const CLI_USAGE = `discovery:staged — enumerate existing approved public feed inventories (offline by default)

  --manifest <path>            Complete manifest snapshot (default manifest/boards.json)
  --receipts <directory>       Retirement receipts (default manifest/receipts)
  --output-dir <directory>     External evidence parent directory (required with --live)
  --run-key <key>              New, non-resumable run key (required with --live)
  --live                       Explicitly enable global HTTP fetch; without it, print a dry-run plan
  --deadline-ms <integer>      Total run deadline, at most 1200000 (default 1200000)
  --max-requests <integer>     Total HTTP request cap, at most 200 (default 200)
  --max-response-bytes <int>   Per-response cap, at most 8388608 (default 8388608)
  --max-total-bytes <integer>  Total response bytes, at most 134217728
  --request-timeout-ms <int>   Per-request timeout, at most 60000 (default 15000)
  --help                       Print this help

Only complete, validator-approved public_page ATS feed entries are attempted. No manifest or database is written.`;

export async function runStagedFeedCollectionCli(
  argv: string[],
  io: { stdout?: (value: string) => void; stderr?: (value: string) => void; signal?: AbortSignal } = {}
) {
  const stdout = io.stdout ?? ((value: string) => process.stdout.write(value));
  const stderr = io.stderr ?? ((value: string) => process.stderr.write(value));
  let cli: StagedFeedCliOptions;
  try {
    cli = parseStagedFeedCliArgs(argv);
    if (cli.help) {
      stdout(`${CLI_USAGE}\n`);
      return 0;
    }
    const raw = readFileSync(cli.manifestPath, "utf8");
    const snapshot = JSON.parse(raw) as unknown;
    const { parsed, counts } = validateStagedManifest(snapshot, cli.receiptsDirectory);
    const selection = selectApprovedBoards(parsed);
    if (!cli.live) {
      const eligible = selection.approved.filter((board) => board.permission?.access_mode === "public_page" && board.provider !== "structured").length;
      stdout(`manifest valid: ${counts.entries} entries (${counts.approved} approved, ${counts.pending} pending, ${counts.retired} retired); ${eligible} public feed boards eligible; network disabled (pass --live to collect)\n`);
      return 0;
    }
    if (!cli.outputDirectory || !cli.runKey) throw new Error("--live requires both --output-dir and --run-key.");
    const result = await runStagedFeedCollection({
      manifestSnapshot: snapshot,
      outputDirectory: cli.outputDirectory,
      runKey: cli.runKey,
      deadlineMs: cli.deadlineMs,
      maxRequests: cli.maxRequests,
      maxResponseBytes: cli.maxResponseBytes,
      maxTotalBytes: cli.maxTotalBytes,
      requestTimeoutMs: cli.requestTimeoutMs,
      receiptsDirectory: cli.receiptsDirectory,
      live: true,
      signal: io.signal,
    });
    stdout(`${JSON.stringify({ runDirectory: result.runDirectory, summary: result.summary }, null, 2)}\n`);
    return result.summary.status === "failed" ? 1 : result.summary.status === "interrupted" ? 130 : 0;
  } catch (error) {
    stderr(`discovery:staged: ${safeFailure(error)}\n`);
    return 1;
  }
}

const invokedDirectly = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const controller = new AbortController();
  const onInterrupt = () => controller.abort(new Error("SIGINT"));
  process.once("SIGINT", onInterrupt);
  runStagedFeedCollectionCli(process.argv.slice(2), { signal: controller.signal }).then((code) => {
    process.removeListener("SIGINT", onInterrupt);
    process.exitCode = code;
  }).catch((error) => {
    process.removeListener("SIGINT", onInterrupt);
    process.stderr.write(`discovery:staged: ${safeFailure(error)}\n`);
    process.exitCode = 1;
  });
}
