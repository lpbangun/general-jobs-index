// Manifest entry construction (M2): deduped employer leads → reviewed registry
// rows in `manifest/boards.json`, merged with reviewer edits.
//
// THE DECIDED SHAPE (architecture.md §7) — every entry, in every review state:
//   employer, domain, sector, careers_url, provider, board_id, geography,
//   permission {access_mode, robots_url, terms_url, reviewed_by, reviewed_at},
//   redistribution, rate_limit {max_rps, honor_retry_after}, review_status,
//   discovery {kind, evidence_url, source_id}, last_fetched_at, last_status.
//
// HONESTY RULES this module enforces on the WRITE path (the validator enforces
// them on the READ path, `manifest/validate.mjs`):
//   * a `pending` entry carries NO committed resolution: `provider`/`board_id`
//     are null until a reviewer approves the board (VAL-MAN-014);
//   * `sector` must be one of the 7 manifest values. It comes from the source
//     when the source states it, else from the pipeline's recorded occupation
//     hint — and only when ALL of the entry's signals agree on ONE value. No
//     hint, conflicting hints, or an out-of-taxonomy stated value means the
//     entry is NOT admitted to the registry (recorded in the resolution report
//     instead): a sector is never guessed, and nothing is bucketed into "other";
//   * `redistribution` is written explicitly on every entry (never derived from
//     fetch success or public readability). Unreviewed entries carry the
//     conservative `metadata_only` scope; only a reviewer widens it;
//   * `rate_limit` is written on every entry: the reviewed limit when one
//     exists, else the conservative house default.
//
// MERGE: regenerating the manifest must never destroy review work. Entries are
// matched by board identity (provider:board_id), else by domain, else by
// employer; a matched entry keeps its reviewed fields (resolution, sector,
// permission, redistribution, rate limit, review status, fetch bookkeeping) and
// refreshes only its provenance. Entries that no longer appear in the lead set
// are RETAINED — "never silently absent" (VAL-MAN-028).
import { readFileSync, writeFileSync } from "node:fs";
import {
  CONSERVATIVE_REDISTRIBUTION,
  DEFAULT_RATE_LIMIT,
  GEOGRAPHY_LABEL,
  isManifestSector,
  manifestEntryIdentity,
  type AccessMode,
  type DiscoveryKind,
  type ManifestProvider,
  type ManifestSector,
  type RedistributionScope,
  type ReviewStatus,
  type SectorBasis,
} from "../../manifest/schema";
import type { BoardResolution } from "./boards";
import { normalizeEmployerName } from "./leads";
import type { EmployerEntry } from "./types";

export type ManifestPermissionBlock = {
  access_mode: AccessMode | null;
  robots_url: string | null;
  terms_url: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
};

export type ManifestRateLimit = {
  max_rps: number;
  honor_retry_after: boolean;
};

export type ManifestDiscovery = {
  kind: DiscoveryKind;
  evidence_url: string;
  /** The discovery source that first cleared this employer (decision #35). */
  source_id?: string;
};

export type ManifestEntry = {
  employer: string;
  domain: string;
  sector: ManifestSector;
  /** Provenance of the reviewed sector claim (see `SECTOR_BASES`). */
  sector_basis?: SectorBasis;
  careers_url: string;
  provider: ManifestProvider | null;
  board_id: string | null;
  geography: string;
  permission: ManifestPermissionBlock;
  redistribution: RedistributionScope;
  rate_limit: ManifestRateLimit;
  review_status: ReviewStatus;
  discovery: ManifestDiscovery;
  last_fetched_at: string | null;
  last_status: string | null;
};

/** A reviewed permission block that a reviewer recorded (an approval receipt). */
export type ReviewRecord = {
  provider: ManifestProvider;
  board_id: string;
  employer: string;
  domain: string;
  sector: ManifestSector;
  sector_basis?: SectorBasis;
  permission: ManifestPermissionBlock;
  redistribution: RedistributionScope;
  rate_limit: ManifestRateLimit;
  review_status: ReviewStatus;
  /** What the reviewer actually checked (URLs, statuses, observations). */
  evidence: string[];
  notes?: string;
};
export type SectorDecision =
  | { sector: ManifestSector; basis: SectorBasis }
  | {
      sector: null;
      reason: "no_sector_evidence" | "conflicting_sector_evidence" | "unknown_sector_value";
    };

/** Decide an entry's sector from the source-stated value + the recorded hints. */
export function decideSector(input: {
  stated?: string | null;
  hints: readonly (string | null | undefined)[];
}): SectorDecision {
  const stated = (input.stated ?? "").trim();
  if (stated) {
    return isManifestSector(stated)
      ? { sector: stated, basis: "source_stated" }
      : { sector: null, reason: "unknown_sector_value" };
  }
  const distinct = [...new Set(input.hints.map((hint) => (hint ?? "").trim()).filter(Boolean))];
  if (distinct.length === 0) return { sector: null, reason: "no_sector_evidence" };
  if (distinct.length > 1) return { sector: null, reason: "conflicting_sector_evidence" };
  return isManifestSector(distinct[0])
    ? { sector: distinct[0], basis: "source_hint" }
    : { sector: null, reason: "unknown_sector_value" };
}

const CAREER_PATH = /(career|jobs|join|hiring|work-with-us|vacanc|positions|apply)/i;
/** Percent-encoded HTML fragments some sources leak into their href attributes. */
const JUNK_PATH = /%22|%3c|%3e|%20%20/i;

/** First-party (employer-owned) link that looks like a careers page. */
export function firstPartyCareersLink(entry: EmployerEntry): string | null {
  const domain = entry.domain.toLowerCase();
  if (!domain) return null;
  for (const link of entry.links) {
    try {
      const url = new URL(link);
      if (url.protocol !== "https:") continue;
      if (JUNK_PATH.test(url.pathname) || JUNK_PATH.test(url.search)) continue;
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (host !== domain && !host.endsWith(`.${domain}`)) continue;
      if (CAREER_PATH.test(url.pathname)) return url.href;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The entry's `careers_url`: the resolved canonical board when there is one,
 * else the employer's own careers-like page, else the employer's site root
 * (the reviewer's next stop), else the hiring evidence that named the employer.
 */
export function careersUrlFor(entry: EmployerEntry, resolution: BoardResolution): string {
  if (resolution.resolved) return resolution.careers_url;
  const firstParty = firstPartyCareersLink(entry);
  if (firstParty) return firstParty;
  if (entry.domain) return `https://${entry.domain}/`;
  return entry.discovery.evidence_url;
}

export function emptyPermissionBlock(): ManifestPermissionBlock {
  return {
    access_mode: null,
    robots_url: null,
    terms_url: null,
    reviewed_by: null,
    reviewed_at: null,
  };
}

export type BuildEntryInput = {
  entry: EmployerEntry;
  resolution: BoardResolution;
  sector: ManifestSector;
  sectorBasis: SectorBasis;
  now?: string;
};

/** Build the PENDING manifest entry for one deduped employer. */
export function buildManifestEntry(input: BuildEntryInput): ManifestEntry {
  const { entry, resolution, sector, sectorBasis } = input;
  return {
    employer: entry.employer,
    domain: entry.domain,
    sector,
    sector_basis: sectorBasis,
    careers_url: careersUrlFor(entry, resolution),
    // A pending entry carries NO committed resolution (VAL-MAN-014) — the
    // candidates live in the resolution report until a reviewer approves.
    provider: null,
    board_id: null,
    geography: GEOGRAPHY_LABEL,
    permission: emptyPermissionBlock(),
    redistribution: CONSERVATIVE_REDISTRIBUTION,
    rate_limit: { ...DEFAULT_RATE_LIMIT },
    review_status: "pending",
    discovery: {
      kind: entry.discovery.kind,
      evidence_url: entry.discovery.evidence_url,
      source_id: entry.primary_source_id,
    },
    last_fetched_at: null,
    last_status: null,
  };
}

/** The reviewed fields a regenerated entry must NOT clobber. */
function carriedOver(existing: ManifestEntry, generated: ManifestEntry): ManifestEntry {
  const reviewed = existing.review_status === "approved" || existing.review_status === "retired";
  return {
    ...generated,
    // Identity: a reviewed entry keeps its reviewer-visible name/domain; an
    // unreviewed one takes the fresh dedupe result.
    employer: reviewed && existing.employer ? existing.employer : generated.employer,
    domain: reviewed && existing.domain ? existing.domain : generated.domain,
    // Reviewed fields — always carried over. An UNREVIEWED (pending) entry
    // refreshes its careers_url from the fresh resolution instead, so a source's
    // malformed link cannot outlive the entry it was written on.
    sector: isManifestSector(existing.sector) ? existing.sector : generated.sector,
    sector_basis: existing.sector_basis ?? generated.sector_basis,
    careers_url: reviewed ? existing.careers_url || generated.careers_url : generated.careers_url,
    provider: existing.provider ?? generated.provider,
    board_id: existing.board_id ?? generated.board_id,
    permission: existing.permission ?? generated.permission,
    redistribution: existing.redistribution ?? generated.redistribution,
    rate_limit: existing.rate_limit ?? generated.rate_limit,
    review_status: existing.review_status ?? generated.review_status,
    last_fetched_at: existing.last_fetched_at ?? null,
    last_status: existing.last_status ?? null,
  };
}

export type MergeResult = {
  entries: ManifestEntry[];
  /** Generated entries that matched an existing reviewed row (review preserved). */
  preserved: string[];
  /** Generated entries with no existing row (fresh pending rows). */
  added: string[];
  /** Existing entries no longer produced by the lead set — retained verbatim. */
  retained: string[];
};

/**
 * Merge freshly generated pending entries with the current manifest. Matching
 * order: board identity (`provider:board_id`), the board the generated entry's
 * RESOLUTION produced (`boardByEntry`, keyed by entry identity — this is how an
 * already-approved row keeps its identity when the dedupe's spelling of the
 * employer or domain changes), then domain, then employer. An existing entry is
 * NEVER deleted by a regeneration.
 */
export function mergeManifestEntries(
  existing: readonly ManifestEntry[],
  generated: readonly ManifestEntry[],
  options: { boardByEntry?: Map<string, string> } = {},
): MergeResult {
  const byBoard = new Map<string, ManifestEntry>();
  const byDomain = new Map<string, ManifestEntry>();
  const byEmployer = new Map<string, ManifestEntry>();
  for (const entry of existing) {
    if (entry.provider && entry.board_id) {
      const key = manifestEntryIdentity(entry);
      if (!byBoard.has(key)) byBoard.set(key, entry);
    }
    if (entry.domain && !byDomain.has(entry.domain.toLowerCase())) byDomain.set(entry.domain.toLowerCase(), entry);
    const employerKey = manifestEntryIdentity({ employer: entry.employer });
    if (!byEmployer.has(employerKey)) byEmployer.set(employerKey, entry);
  }

  const preserved: string[] = [];
  const added: string[] = [];
  const used = new Set<ManifestEntry>();
  const merged: ManifestEntry[] = generated.map((entry) => {
    const resolvedBoard = options.boardByEntry?.get(manifestEntryIdentity(entry));
    const boardMatch = entry.provider && entry.board_id ? byBoard.get(manifestEntryIdentity(entry)) : undefined;
    const match =
      boardMatch ??
      (resolvedBoard ? byBoard.get(`board:${resolvedBoard}`) : undefined) ??
      (entry.domain ? byDomain.get(entry.domain.toLowerCase()) : undefined) ??
      byEmployer.get(manifestEntryIdentity({ employer: entry.employer }));
    if (!match) {
      added.push(manifestEntryIdentity(entry));
      return entry;
    }
    used.add(match);
    preserved.push(manifestEntryIdentity(entry));
    return carriedOver(match, entry);
  });

  const retained: string[] = [];
  for (const entry of existing) {
    if (used.has(entry)) continue;
    retained.push(manifestEntryIdentity(entry));
    merged.push(entry);
  }

  return { entries: merged, preserved, added, retained };
}

/**
 * Apply reviewer approval records (the entry-level receipts) to a manifest:
 * the record's permission block, sector, redistribution, rate limit and status
 * are written onto the matching entry. Matching order: the entry's committed
 * board identity, the board the entry's RESOLUTION produced (`boardByEntry`,
 * keyed by entry identity — how a reviewer's board review finds a still-pending
 * entry), then the domain, then the employer name. Unmatched records are
 * reported — never applied by guesswork.
 */
export function applyReviewRecords(
  entries: readonly ManifestEntry[],
  records: readonly ReviewRecord[],
  options: { boardByEntry?: Map<string, string> } = {},
): { entries: ManifestEntry[]; applied: string[]; unmatched: string[] } {
  const byBoard = new Map<string, number>();
  const byDomain = new Map<string, number>();
  const byEmployer = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (entry.provider && entry.board_id) {
      const key = manifestEntryIdentity(entry);
      if (!byBoard.has(key)) byBoard.set(key, index);
    }
    const resolved = options.boardByEntry?.get(manifestEntryIdentity(entry));
    if (resolved) {
      const key = `board:${resolved}`;
      if (!byBoard.has(key)) byBoard.set(key, index);
    }
    if (entry.domain && !byDomain.has(entry.domain.toLowerCase())) byDomain.set(entry.domain.toLowerCase(), index);
    const employerKey = normalizeEmployerName(entry.employer);
    if (!byEmployer.has(employerKey)) byEmployer.set(employerKey, index);
  });
  const next = [...entries];
  const applied: string[] = [];
  const unmatched: string[] = [];
  for (const record of records) {
    const index =
      byBoard.get(manifestEntryIdentity(record)) ??
      (record.domain ? byDomain.get(record.domain.toLowerCase()) : undefined) ??
      (record.employer ? byEmployer.get(normalizeEmployerName(record.employer)) : undefined);
    if (index === undefined) {
      unmatched.push(manifestEntryIdentity(record));
      continue;
    }
    const current = next[index];
    next[index] = {
      ...current,
      // The reviewer's verified identity wins over the dedupe's raw spelling.
      employer: record.employer || current.employer,
      domain: record.domain || current.domain,
      provider: record.provider,
      board_id: record.board_id,
      sector: record.sector,
      sector_basis: record.sector_basis ?? "reviewed",
      permission: record.permission,
      redistribution: record.redistribution,
      rate_limit: record.rate_limit,
      review_status: record.review_status,
    };
    applied.push(manifestEntryIdentity(record));
  }
  return { entries: next, applied, unmatched };
}

export function readManifestEntries(path: string): ManifestEntry[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw)) throw new Error(`${path} must be a JSON array of manifest entries.`);
  return raw as ManifestEntry[];
}

export function writeManifestEntries(path: string, entries: readonly ManifestEntry[]): void {
  writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`);
}
