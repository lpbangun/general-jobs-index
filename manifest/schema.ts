// Manifest schema of record (M2, decisions #29-#38) — the decided vocabulary and
// the two load-bearing rules the discovery pipeline and the manifest validator
// must agree on. This module is data + pure predicates only (no I/O, no Node
// imports), so both the discovery pipeline and the manifest validator can import
// it as the single source of the enums.
//
// ---------------------------------------------------------------------------
// IDENTITY-CONFLICT PRECEDENCE (decision #34 — deterministic, order-independent)
// ---------------------------------------------------------------------------
// When several leads describe the SAME employer but disagree on the employer
// name spelling, the domain (apex vs `www.` vs redirect), or the sector, the
// winner is decided by SOURCE PRECEDENCE, never by arrival order:
//
//   1. the lead whose source carries the MOST RECENT `reviewed_at` wins;
//   2. ties break by LEXICOGRAPHIC `source_id` (ascending);
//   3. a remaining same-source tie breaks by lexicographic `evidence_url`,
//      then by lexicographic `lead_id`, so even same-source conflicts are
//      reproducible byte-for-byte.
//
// The entry's `discovery` block is a separate decision (#35): it carries the
// PRIMARY = FIRST-CLEARED source's `kind` + `evidence_url` (earliest
// `reviewed_at`, `source_id` tiebreak), while the identity fields (employer,
// domain, sector) follow rule (1)-(3) above. Losing variants are retained as
// provenance — never silently dropped (decision #35: ALL signals persisted).
//
// Determinism is asserted by `evals/lead-dedupe.test.ts`: shuffling the lead
// arrival order N times must yield byte-identical canonical output.
// ---------------------------------------------------------------------------

/** The 7-sector manifest taxonomy (VAL-MAN-020). NOT the jobs-row taxonomy. */
export const MANIFEST_SECTORS = [
  "healthcare",
  "finance",
  "education",
  "manufacturing",
  "retail",
  "hospitality",
  "logistics",
] as const;

export type ManifestSector = (typeof MANIFEST_SECTORS)[number];

/** `discovery.kind` (decision #29) — the evidence class of a lead/entry. */
export const DISCOVERY_KINDS = [
  "lca_filing",
  "sector_directory",
  "open_dataset",
  "cleared_index",
  "manual",
] as const;

export type DiscoveryKind = (typeof DISCOVERY_KINDS)[number];

/**
 * `access_mode` of a source receipt / permission block (decisions #31/#37).
 * ONLY `public_page` yields collected leads: `awaiting_permission` sources are
 * reported but never fetched, and `manual_import` sources are never fetched
 * automatically (there is no import endpoint — decision #37).
 */
export const ACCESS_MODES = ["public_page", "awaiting_permission", "manual_import"] as const;

export type AccessMode = (typeof ACCESS_MODES)[number];

export const REVIEW_STATUSES = ["approved", "pending", "retired"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** `redistribution` is its own REVIEWED field (decision #40 / VAL-MAN-018). */
export const REDISTRIBUTION_SCOPES = ["attribution", "metadata_only"] as const;
export type RedistributionScope = (typeof REDISTRIBUTION_SCOPES)[number];

/**
 * The 8 provider buckets a manifest entry may declare (decision #36): the seven
 * ATS families the ported detection resolves plus `structured` (first-party
 * JSON-LD / semantic career pages). `manual` is deliberately NOT a manifest
 * provider — the validator never coerces an unknown provider to `structured`
 * (VAL-MAN-025), and the runner never fetches a manual source.
 */
export const MANIFEST_PROVIDERS = [
  "ashby",
  "greenhouse",
  "lever",
  "workable",
  "recruitee",
  "personio",
  "smartrecruiters",
  "structured",
] as const;

export type ManifestProvider = (typeof MANIFEST_PROVIDERS)[number];

/**
 * The honest US-eligibility label every manifest entry carries (VAL-MAN-021).
 * Never "remote-only", never a work-authorization claim: the label states what
 * the index actually keeps (US-eligible postings) and names the global /
 * unspecified-remote caveat instead of hiding it.
 */
export const GEOGRAPHY_LABEL = "US-eligible postings, including global/unspecified remote";

/**
 * The conservative rate limit written on an entry whose board-specific limit
 * has not been reviewed yet: slow, and always honoring `Retry-After`. A
 * reviewer may tighten or raise it with a receipt; the validator only enforces
 * the shape (`max_rps` positive number, `honor_retry_after` boolean).
 */
export const DEFAULT_RATE_LIMIT = { max_rps: 0.5, honor_retry_after: true } as const;

/**
 * The conservative redistribution scope written on an entry nobody has
 * reviewed for republishing yet. `metadata_only` is the NARROWER scope: no
 * third-party description is ever emitted. It is never derived from fetch
 * success or public readability (VAL-MAN-018) — it is the explicit reviewed
 * value the writer commits, and a reviewer widens it to `attribution` only by
 * editing the entry.
 */
export const CONSERVATIVE_REDISTRIBUTION: RedistributionScope = "metadata_only";

/**
 * How an entry's `sector` was decided — the provenance of the reviewed claim
 * (VAL-MAN-020 is enforced on the value; this records the basis):
 * `source_stated` = the discovery source states the sector for the employer;
 * `source_hint` = the pipeline's recorded occupation hint agreed across ALL of
 * the entry's hiring signals (never a free-text bucket, never "other");
 * `reviewed` = a reviewer assigned/confirmed the sector for an approved entry.
 */
export const SECTOR_BASES = ["source_stated", "source_hint", "reviewed"] as const;
export type SectorBasis = (typeof SECTOR_BASES)[number];

/**
 * Global board-id sanitizer, VERBATIM from the ported detection
 * (`src/lib/ats-adapters.ts` `safeBoard`, decision #30).
 */
export const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

/** Per-provider endpoint constraints (ported, decision #30). */
export const PROVIDER_BOARD_ID_PATTERNS = {
  recruitee: /^[a-z0-9-]+$/i,
  personio: /^[a-z0-9-]+\.jobs\.personio\.(?:de|com)$/i,
  smartrecruiters: /^[a-z0-9_-]{1,100}$/i,
} as const;

/**
 * The five non-null fields of a discovery-SOURCE receipt (decision #31) and of
 * an entry's `permission` block. `source_id`/`kind`/`url` are the identity of
 * the receipt itself; these five are the ones a reviewer must fill in.
 */
export const RECEIPT_FIELDS = [
  "robots_url",
  "terms_url",
  "access_mode",
  "reviewed_by",
  "reviewed_at",
] as const;

export type ReceiptField = (typeof RECEIPT_FIELDS)[number];

export function isManifestSector(value: unknown): value is ManifestSector {
  return typeof value === "string" && (MANIFEST_SECTORS as readonly string[]).includes(value);
}

export function isDiscoveryKind(value: unknown): value is DiscoveryKind {
  return typeof value === "string" && (DISCOVERY_KINDS as readonly string[]).includes(value);
}

export function isAccessMode(value: unknown): value is AccessMode {
  return typeof value === "string" && (ACCESS_MODES as readonly string[]).includes(value);
}

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return typeof value === "string" && (REVIEW_STATUSES as readonly string[]).includes(value);
}

export function boardIdIsValid(value: unknown): value is string {
  return typeof value === "string" && BOARD_ID_PATTERN.test(value);
}

export function isManifestProvider(value: unknown): value is ManifestProvider {
  return typeof value === "string" && (MANIFEST_PROVIDERS as readonly string[]).includes(value);
}

export function isSectorBasis(value: unknown): value is SectorBasis {
  return typeof value === "string" && (SECTOR_BASES as readonly string[]).includes(value);
}

/**
 * The permission-block fields an `approved` entry must carry non-null
 * (VAL-MAN-017/023/036). Mirrors the validator's rule so the writer and the
 * tests can ask the same question without re-implementing it.
 */
export function permissionGaps(permission: unknown): string[] {
  const block = (permission && typeof permission === "object" ? permission : {}) as Record<
    string,
    unknown
  >;
  const gaps: string[] = [];
  for (const field of RECEIPT_FIELDS) {
    const value = block[field];
    if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
      gaps.push(`permission.${field}`);
    }
  }
  if (!isAccessMode(block.access_mode) && !gaps.includes("permission.access_mode")) {
    gaps.push("permission.access_mode");
  }
  return gaps;
}

/**
 * The stable identity of a manifest entry, used to merge a regenerated entry
 * set with reviewer edits instead of clobbering them: a resolved board is
 * identified by `provider:board_id`, everything else by its apex domain, else
 * by the normalized employer name.
 */
export function manifestEntryIdentity(entry: {
  provider?: string | null;
  board_id?: string | null;
  domain?: string | null;
  employer?: string | null;
}): string {
  const board = (entry.board_id ?? "").trim().toLowerCase();
  const provider = (entry.provider ?? "").trim().toLowerCase();
  if (provider && board) return `board:${provider}:${board}`;
  const domain = (entry.domain ?? "").trim().toLowerCase();
  if (domain) return `domain:${domain}`;
  return `employer:${(entry.employer ?? "").trim().toLowerCase()}`;
}

/**
 * The precedence comparator behind rule (1)-(2) above: most recent `reviewed_at`
 * first, then lexicographic `source_id`. Exported so the dedupe, the manifest
 * writer, and the tests all rank sources identically.
 */
export function compareSourcePrecedence(
  left: { source_id: string; reviewed_at: string },
  right: { source_id: string; reviewed_at: string },
): number {
  const leftTime = Date.parse(left.reviewed_at);
  const rightTime = Date.parse(right.reviewed_at);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  return left.source_id < right.source_id ? -1 : left.source_id > right.source_id ? 1 : 0;
}

/**
 * The FIRST-CLEARED comparator (decision #35): earliest `reviewed_at` first,
 * then lexicographic `source_id`. Used for the entry's primary `discovery`
 * provenance only — identity conflicts use `compareSourcePrecedence`.
 */
export function compareFirstCleared(
  left: { source_id: string; reviewed_at: string },
  right: { source_id: string; reviewed_at: string },
): number {
  const leftTime = Date.parse(left.reviewed_at);
  const rightTime = Date.parse(right.reviewed_at);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return left.source_id < right.source_id ? -1 : left.source_id > right.source_id ? 1 : 0;
}
