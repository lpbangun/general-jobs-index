// Manifest build CLI (M2): deduped employers → resolved boards → the registry.
//
//   pnpm manifest:build -- --employers reports/discovery/employers.json \
//                         --leads reports/discovery/leads.json \
//                         --probe-structured 40
//
// What it does, in order:
//   1. reads the deduped employer dump (regenerable with `pnpm discovery:collect`)
//      and the lead dump that carries each lead's recorded sector hint;
//   2. decides each employer's sector honestly (source-stated, else the
//      recorded hint only when ALL signals agree — otherwise the employer is
//      recorded in the report and NOT admitted: no guessing, no "other" bucket);
//   3. resolves each admitted employer's canonical board from ITS OWN LINKS via
//      the ported `detectAtsCandidatesFromLinks`; two or more distinct
//      candidates are AMBIGUOUS and stay unresolved (never guessed);
//   4. optionally VERIFIES first-party career pages as structured sources
//      (`--probe-structured <n>`, real network, robots-prechecked, rate-limited
//      — this is the milestone's authorized discovery research, and it writes
//      nothing but evidence);
//   5. builds pending entries, merges them with the current manifest (reviewer
//      work is preserved; nothing is ever deleted), applies the reviewer
//      approval records when a reviews file exists, and writes
//      `manifest/boards.json` + `reports/discovery/board-resolution.json`.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createHttpTransport } from "./collectors";
import {
  detectBoardCandidates,
  probeStructuredSource,
  resolveBoardFromLinks,
  robotsDisallowsAll,
  type BoardCandidate,
  type BoardResolution,
  type StructuredQualification,
} from "./boards";
import {
  applyReviewRecords,
  buildManifestEntry,
  decideSector,
  mergeManifestEntries,
  readManifestEntries,
  writeManifestEntries,
  type ManifestEntry,
  type ReviewRecord,
} from "./manifest";
import { manifestEntryIdentity } from "../../manifest/schema";
import type { DiscoveryLead, EmployerEntry } from "./types";

const USAGE = `manifest:build — build/refresh manifest/boards.json from the deduped leads

  --employers <path>        Employer dump (default reports/discovery/employers.json).
  --leads <path>            Lead dump carrying sector hints (default reports/discovery/leads.json).
  --manifest <path>         Manifest to merge into (default manifest/boards.json).
  --report <path>           Resolution report (default reports/discovery/board-resolution.json).
  --reviews <path>          Reviewer approval records (default manifest/reviews.json when present).
  --probe-structured <n>    Verify up to <n> first-party career pages (real network; default 0).
  --now <iso>               Timestamp for the report (default: now).
  --dry-run                 Resolve + report only; write nothing.
  --help                    Print this usage.

The resolution pass never guesses: no candidate ⇒ unresolved; several distinct
candidates ⇒ ambiguous/unresolved; a page resolves to \`structured\` only after a
verified JobPosting JSON-LD / semantic posting fetch.`;

export type ManifestBuildOptions = {
  employersPath: string;
  leadsPath: string;
  manifestPath: string;
  reportPath: string;
  reviewsPath: string;
  probeStructured: number;
  now: string | null;
  dryRun: boolean;
  help: boolean;
};

export function parseManifestBuildArgs(argv: string[]): ManifestBuildOptions {
  const options: ManifestBuildOptions = {
    employersPath: "reports/discovery/employers.json",
    leadsPath: "reports/discovery/leads.json",
    manifestPath: "manifest/boards.json",
    reportPath: "reports/discovery/board-resolution.json",
    reviewsPath: "manifest/reviews.json",
    probeStructured: 0,
    now: null,
    dryRun: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
      index += 1;
      return next;
    };
    if (flag === "--") continue;
    else if (flag === "--employers") options.employersPath = value();
    else if (flag === "--leads") options.leadsPath = value();
    else if (flag === "--manifest") options.manifestPath = value();
    else if (flag === "--report") options.reportPath = value();
    else if (flag === "--reviews") options.reviewsPath = value();
    else if (flag === "--probe-structured") options.probeStructured = Number(value());
    else if (flag === "--now") options.now = value();
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${flag}.`);
  }
  if (!Number.isInteger(options.probeStructured) || options.probeStructured < 0) {
    throw new Error("--probe-structured must be a non-negative integer.");
  }
  return options;
}

type ExcludedEntry = {
  employer: string;
  domain: string;
  reason: string;
  detail: string;
  /** A board that WOULD resolve if the missing piece (sector) were supplied. */
  resolved_provider?: string;
  resolved_board_id?: string;
};

export type ResolutionReportRow = {
  employer: string;
  domain: string;
  sector: string;
  sector_basis: string;
  resolved: boolean;
  reason: "resolved_ats" | "resolved_structured" | "ambiguous" | "no_candidate";
  provider: string | null;
  board_id: string | null;
  careers_url: string;
  candidates: { provider: string; board_id: string; evidence_url: string }[];
  structured: StructuredQualification | null;
  /** Whether the employer made it into the manifest, and why not when it did not. */
  admitted: boolean;
  excluded_reason: string | null;
};

export type StructuredProbeRow = {
  url: string;
  host: string;
  outcome: "qualified" | "not_structured" | "http_error" | "robots_disallow" | "skipped";
  detail: string;
  postings?: number;
};

export type ManifestBuildReport = {
  generated_at: string;
  inputs: Record<string, string>;
  counts: Record<string, number>;
  excluded: ExcludedEntry[];
  resolutions: ResolutionReportRow[];
  probes: StructuredProbeRow[];
  merge: { preserved: string[]; added: string[]; retained: string[] };
  reviews: { applied: string[]; unmatched: string[] };
};

export type ManifestBuildDependencies = {
  /** Override the structured verifier (tests inject a stub; default is real). */
  probe?: typeof probeStructuredSource;
  /** Override the robots fetch (tests inject a stub). */
  fetchRobots?: (host: string) => Promise<string>;
  transport?: ReturnType<typeof createHttpTransport>;
  writeFile?: (path: string, text: string) => void;
};

type Dump<T> = { collected_at?: string; employers?: T[]; leads?: T[] };

function readDump<T>(path: string, key: "employers" | "leads"): T[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (Array.isArray(raw)) return raw as T[];
  const dump = raw as Dump<T>;
  const list = dump[key];
  if (!Array.isArray(list)) throw new Error(`${path} does not contain a "${key}" array.`);
  return list;
}

/** Build the manifest (pure part): returns entries + report, writes nothing. */
export function buildManifest(input: {
  employers: EmployerEntry[];
  hintsByLead: Map<string, string>;
  existing: ManifestEntry[];
  now: string;
  probes: StructuredProbeRow[];
  structuredByUrl: Map<string, StructuredQualification>;
  inputs: Record<string, string>;
}): { entries: ManifestEntry[]; report: ManifestBuildReport } {
  const excluded: ExcludedEntry[] = [];
  const resolutions: ResolutionReportRow[] = [];
  const pending: ManifestEntry[] = [];
  /** Entry identity -> the board its resolution produced (approved-row linking). */
  const boardByEntry = new Map<string, string>();

  for (const employer of input.employers) {
    const hints = employer.signals.map((signal) => input.hintsByLead.get(signal.lead_id));
    const decision = decideSector({ stated: employer.sector, hints });
    const candidates: BoardCandidate[] = detectBoardCandidates(employer.links);
    const structured = structuredQualificationFor(employer, input.structuredByUrl);
    const resolution: BoardResolution = resolveBoardFromLinks(employer.links, { structured });
    // Every employer gets a resolution row — admitted or not — so the
    // resolution evidence survives even when the registry row cannot be built.
    let excludedReason: string | null = null;
    let detail = "";
    if (!decision.sector) {
      excludedReason = decision.reason;
      detail =
        decision.reason === "no_sector_evidence"
          ? "no sector evidence in the employer's hiring signals — never bucketed into another sector"
          : decision.reason === "conflicting_sector_evidence"
            ? "the employer's signals disagree on the sector — no committed sector"
            : "the stated sector is outside the 7-value manifest taxonomy";
    } else if (!employer.domain && !resolution.resolved) {
      // No domain and no resolved board: the row would carry neither the
      // employer's own site nor a board identity. Recorded, never guessed.
      excludedReason = "no_domain";
      detail = "no employer domain and no resolved board — the registry row would carry no identity";
    }
    const row: ResolutionReportRow = {
      employer: employer.employer,
      domain: employer.domain,
      sector: decision.sector ?? "",
      sector_basis: decision.sector ? decision.basis : "none",
      resolved: resolution.resolved,
      reason: resolution.resolved
        ? resolution.provider === "structured"
          ? "resolved_structured"
          : "resolved_ats"
        : resolution.reason === "ambiguous"
          ? "ambiguous"
          : "no_candidate",
      provider: resolution.resolved ? resolution.provider : null,
      board_id: resolution.resolved ? resolution.board_id : null,
      careers_url: resolution.resolved ? resolution.careers_url : "",
      candidates: candidates.map((candidate) => ({
        provider: candidate.provider,
        board_id: candidate.board_id,
        evidence_url: candidate.evidence_url,
      })),
      structured: resolution.structured ?? null,
      admitted: excludedReason === null,
      excluded_reason: excludedReason,
    };
    resolutions.push(row);
    if (excludedReason || !decision.sector) {
      excluded.push({
        employer: employer.employer,
        domain: employer.domain,
        reason: excludedReason ?? "no_sector_evidence",
        detail,
        ...(resolution.resolved
          ? { resolved_provider: resolution.provider, resolved_board_id: resolution.board_id }
          : {}),
      });
      continue;
    }
    const pendingEntry = buildManifestEntry({
      entry: employer,
      resolution,
      sector: decision.sector,
      sectorBasis: decision.basis,
    });
    if (resolution.resolved && resolution.provider && resolution.board_id) {
      boardByEntry.set(
        manifestEntryIdentity(pendingEntry),
        `${resolution.provider}:${resolution.board_id.toLowerCase()}`,
      );
    }
    pending.push(pendingEntry);
  }

  const merge = mergeManifestEntries(input.existing, pending, { boardByEntry });
  const counts: Record<string, number> = {
    employers: input.employers.length,
    admitted: pending.length,
    excluded: excluded.length,
    excluded_with_resolved_board: excluded.filter((row) => row.resolved_board_id).length,
    resolved_ats: resolutions.filter((row) => row.reason === "resolved_ats").length,
    resolved_structured: resolutions.filter((row) => row.reason === "resolved_structured").length,
    ambiguous: resolutions.filter((row) => row.reason === "ambiguous").length,
    no_candidate: resolutions.filter((row) => row.reason === "no_candidate").length,
    probes: input.probes.length,
  };
  return {
    entries: merge.entries,
    report: {
      generated_at: input.now,
      inputs: input.inputs,
      counts,
      excluded,
      resolutions,
      probes: input.probes,
      merge: { preserved: merge.preserved, added: merge.added, retained: merge.retained },
      reviews: { applied: [], unmatched: [] },
    },
  };
}

function structuredQualificationFor(
  employer: EmployerEntry,
  structuredByUrl: Map<string, StructuredQualification>,
): StructuredQualification | null {
  if (detectBoardCandidates(employer.links).length > 0) return null;
  for (const link of employer.links) {
    const qualification = structuredByUrl.get(link);
    if (qualification) return qualification;
  }
  return null;
}

/**
 * The bounded structured-verification pass: one first-party career page per
 * admitted employer, robots-prechecked, paced, capped by `--probe-structured`.
 * Returns the evidence rows; it writes nothing.
 */
export async function runStructuredProbes(input: {
  employers: EmployerEntry[];
  limit: number;
  transport: ReturnType<typeof createHttpTransport>;
  probe: typeof probeStructuredSource;
  fetchRobots: (host: string) => Promise<string>;
}): Promise<{ probes: StructuredProbeRow[]; structuredByUrl: Map<string, StructuredQualification> }> {
  const rows: StructuredProbeRow[] = [];
  const structuredByUrl = new Map<string, StructuredQualification>();
  const robotsCache = new Map<string, string>();
  let used = 0;
  for (const employer of input.employers) {
    if (used >= input.limit) break;
    if (!employer.domain) continue;
    if (detectBoardCandidates(employer.links).length > 0) continue;
    const url = firstPartyCareerCandidate(employer);
    if (!url) continue;
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    used += 1;
    if (!robotsCache.has(host)) {
      let robots = "";
      try {
        robots = await input.fetchRobots(host);
      } catch {
        robots = "";
      }
      robotsCache.set(host, robots);
    }
    if (robotsDisallowsAll(robotsCache.get(host) ?? "")) {
      rows.push({ url, host, outcome: "robots_disallow", detail: "robots.txt disallows every path for user-agent *" });
      continue;
    }
    const fetcher = transportFetcher(input.transport);
    const result = await input.probe(url, { fetcher, domain: employer.domain });
    if (result.qualified) {
      rows.push({
        url,
        host,
        outcome: "qualified",
        detail: `verified ${result.evidence} with ${result.postings} posting(s)`,
        postings: result.postings,
      });
      structuredByUrl.set(url, {
        careers_url: result.careers_url,
        board_id: result.board_id,
        evidence: result.evidence,
        postings: result.postings,
      });
    } else {
      rows.push({
        url,
        host,
        outcome: result.reason === "http_error" ? "http_error" : "not_structured",
        detail: result.reason === "http_error" ? `HTTP ${result.status ?? "error"}` : "no JobPosting JSON-LD / semantic posting found",
      });
    }
  }
  return { probes: rows, structuredByUrl };
}

/** First-party career-like link, else the employer's site root. */
function firstPartyCareerCandidate(employer: EmployerEntry): string | null {
  const domain = employer.domain.toLowerCase();
  if (!domain) return null;
  for (const link of employer.links) {
    try {
      const url = new URL(link);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== domain && !host.endsWith(`.${domain}`)) continue;
      if (/(career|jobs|join|hiring|work-with-us|vacanc|positions)/i.test(url.pathname)) return url.href;
    } catch {
      continue;
    }
  }
  return `https://${domain}/`;
}

/** Adapt the paced discovery transport to the fetch shape the probe expects. */
export function transportFetcher(transport: ReturnType<typeof createHttpTransport>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = await transport.get(url);
    return new Response(response.body, { status: response.status });
  }) as typeof fetch;
}

export async function runManifestBuild(
  argv: string[],
  dependencies: ManifestBuildDependencies = {},
): Promise<number> {
  const options = parseManifestBuildArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const now = options.now ?? new Date().toISOString();
  const employers = readDump<EmployerEntry>(options.employersPath, "employers");
  const leads = readDump<DiscoveryLead>(options.leadsPath, "leads");
  const hintsByLead = new Map<string, string>();
  for (const lead of leads) {
    if (lead.sector_hint) hintsByLead.set(lead.lead_id, lead.sector_hint);
  }
  const existing = existsSync(options.manifestPath) ? readManifestEntries(options.manifestPath) : [];
  const transport = dependencies.transport ?? createHttpTransport();
  const probe = dependencies.probe ?? probeStructuredSource;
  const fetchRobots =
    dependencies.fetchRobots ??
    (async (host: string) => {
      const response = await transport.get(`https://${host}/robots.txt`);
      return response.body;
    });

  const { probes, structuredByUrl } =
    options.probeStructured > 0
      ? await runStructuredProbes({
          employers,
          limit: options.probeStructured,
          transport,
          probe,
          fetchRobots,
        })
      : { probes: [] as StructuredProbeRow[], structuredByUrl: new Map<string, StructuredQualification>() };

  const built = buildManifest({
    employers,
    hintsByLead,
    existing,
    now,
    probes,
    structuredByUrl,
    inputs: {
      employers: options.employersPath,
      leads: options.leadsPath,
      manifest: options.manifestPath,
    },
  });

  let entries = built.entries;
  if (existsSync(options.reviewsPath)) {
    const records = JSON.parse(readFileSync(options.reviewsPath, "utf8")) as ReviewRecord[];
    // The resolution report is what links a reviewer's board review (which names
    // a provider + board_id) to the still-pending entry that produced it.
    const boardByEntry = new Map<string, string>();
    for (const row of built.report.resolutions) {
      if (!row.admitted || !row.resolved || !row.provider || !row.board_id) continue;
      boardByEntry.set(
        manifestEntryIdentity({ domain: row.domain, employer: row.employer }),
        `${row.provider}:${row.board_id.toLowerCase()}`,
      );
    }
    const applied = applyReviewRecords(entries, records, { boardByEntry });
    entries = applied.entries;
    built.report.reviews = { applied: applied.applied, unmatched: applied.unmatched };
    built.report.counts.reviews_applied = applied.applied.length;
    built.report.counts.reviews_unmatched = applied.unmatched.length;
  }

  const write = dependencies.writeFile ?? ((path: string, text: string) => writeFileSync(path, text));
  if (!options.dryRun) {
    writeManifestEntries(options.manifestPath, entries);
    write(options.reportPath, `${JSON.stringify(built.report, null, 2)}\n`);
  }

  const summary = {
    generated_at: now,
    dry_run: options.dryRun,
    manifest: options.manifestPath,
    report: options.reportPath,
    ...built.report.counts,
    merge: built.report.merge,
    reviews: built.report.reviews,
    probes: built.report.probes.length,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runManifestBuild(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`manifest:build failed: ${String(error)}\n`);
      process.exit(1);
    },
  );
}
