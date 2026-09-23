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
