// Signal-first discovery types (M2, architecture.md §7 + decisions #29-#38).
//
// The vocabulary itself (kinds, access modes, the 7-sector taxonomy, the
// identity precedence rule) lives in `manifest/schema.ts` — the manifest schema
// of record — and is re-exported here so discovery code has one import site.
import type { AccessMode, DiscoveryKind, ManifestSector } from "../../manifest/schema";

export type { AccessMode, DiscoveryKind, ManifestSector };

/** A written review revision of a source receipt (decision #32, VAL-MAN-005). */
export type SourceReviewRevision = {
  reviewed_by: string;
  reviewed_at: string;
  access_mode: AccessMode;
  note?: string;
};

/**
 * A discovery-SOURCE permission receipt (`manifest/sources.json`, decision #31).
 *
 * The five receipt fields are the ones VAL-MAN-001 asserts non-null:
 * `robots_url`, `terms_url`, `access_mode`, `reviewed_by`, `reviewed_at`.
 * `sectors` and `notes` are reviewer annotations; `review_history` keeps every
 * earlier review so a re-review never erases the record (decision #32).
 */
export type SourceReceipt = {
  source_id: string;
  kind: DiscoveryKind;
  url: string;
  robots_url: string | null;
  terms_url: string | null;
  access_mode: AccessMode | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  sectors?: string[];
  notes?: string;
  review_history?: SourceReviewRevision[];
};

/** Why a source is or is not collectable — the gate verdict (decision #37). */
export type CollectionGateVerdict = {
  collect: boolean;
  reason: "public_page" | "awaiting_permission" | "manual_import" | "incomplete_receipt";
  detail: string;
};

/** A lead as it arrives from a source, before admission. */
export type LeadCandidate = {
  source_id: string;
  employer: string;
  /** Employer domain (apex or any host form; normalized at admission). */
  domain?: string;
  /** Employer-level legacy manifest sector only; this is not a jobs-row sector. */
  sector?: string;
  /** Non-authoritative keyword hint kept for review (never a committed sector). */
  sector_hint?: string;
  role_function?: string;
  title?: string;
  location?: string;
  /** Posting / careers / ATS links the source row carries. */
  links?: string[];
  /** The hiring evidence URL (posting URL, careers/hiring link, filing ref). */
  evidence_url: string;
  /** Source-stated collection time; defaults to the cycle's `collected_at`. */
  collected_at?: string;
  /** Small metadata payload (never third-party descriptions verbatim). */
  payload?: Record<string, unknown>;
};

/** An admitted lead: evidence-carrying, receipt-cleared, lane-safe. */
export type DiscoveryLead = {
  lead_id: string;
  source_id: string;
  kind: DiscoveryKind;
  employer: string;
  /** Normalized apex domain ("" when the source states none). */
  domain: string;
  /** Employer-level seven-value manifest taxonomy; job rows use SectorName instead. */
  sector: ManifestSector | "";
  sector_hint?: string;
  role_function?: string;
  title?: string;
  location?: string;
  links: string[];
  evidence_url: string;
  collected_at: string;
  payload?: Record<string, unknown>;
};

/** Why a lead was rejected — always attributed to the lead and the field. */
export type LeadRejection = {
  source_id: string;
  employer: string;
  evidence_url: string;
  reason:
    | "unknown_source"
    | "incomplete_receipt"
    | "access_mode_gated"
    | "receipt_predates_collection"
    | "missing_employer"
    | "missing_hiring_evidence"
    | "domain_only_evidence"
    | "unknown_sector";
  field: string;
  message: string;
};

/** One lead's persisted signal reference inside a deduped employer entry. */
export type LeadSignalRef = {
  lead_id: string;
  source_id: string;
  kind: DiscoveryKind;
  evidence_url: string;
  collected_at: string;
  employer: string;
  domain: string;
  sector: string;
  reviewed_at: string;
};

/** A losing identity variant, retained as provenance (decision #35). */
export type IdentityConflict = {
  field: "employer" | "domain" | "sector";
  winner: string;
  winner_source_id: string;
  losers: { value: string; source_id: string }[];
};

/** One employer identity after dedupe (VAL-MAN-010/011/012). */
export type EmployerEntry = {
  identity_key: string;
  employer: string;
  domain: string;
  sector: string;
  /** Identity winner (rule (1)-(3) of the precedence block in manifest/schema.ts). */
  identity_source_id: string;
  /** Primary = FIRST-CLEARED source's provenance (decision #35). */
  primary_source_id: string;
  discovery: { kind: DiscoveryKind; evidence_url: string };
  links: string[];
  signal_count: number;
  signals: LeadSignalRef[];
  conflicts: IdentityConflict[];
};

/** Per-source outcome of a discovery cycle (reporting only, never a lead). */
export type SourceCycleOutcome = {
  source_id: string;
  kind: DiscoveryKind;
  access_mode: AccessMode | null;
  gate: "collect" | "skip";
  gate_reason: CollectionGateVerdict["reason"];
  fetched: boolean;
  leads_admitted: number;
  leads_rejected: number;
  notes: string;
  /** Source-level failure (one source's error never aborts the cycle). */
  error?: string;
};

export type WikidataEmployerEvidence = {
  source_id: string;
  qid: string;
  entity_url: string;
  employer_label: string;
  official_website: string;
  domain: string;
  industry_labels?: string[];
  country_qid?: string;
};

export type DiscoveryCycleResult = {
  collected_at: string;
  outcomes: SourceCycleOutcome[];
  leads: DiscoveryLead[];
  rejected: LeadRejection[];
  entries: EmployerEntry[];
  /** Every URL the cycle actually fetched (the never-fetched assertions read this). */
  fetches: string[];
  /** Directory records only corroborate exact-domain matches from hiring leads. */
  supporting_evidence?: Array<WikidataEmployerEvidence & { matched_leads: number }>;
};

/** Thrown by the manifest validator path when a manifest entry is unusable. */
export class ManifestRejectedError extends Error {
  readonly entry: string;
  readonly field: string;

  constructor(entry: string, field: string, message: string) {
    super(message);
    this.name = "ManifestRejectedError";
    this.entry = entry;
    this.field = field;
  }
}

/** Thrown when a lead cannot be admitted (attributed: lead + field). */
export class LeadRejectedError extends Error {
  readonly rejection: LeadRejection;

  constructor(rejection: LeadRejection) {
    super(rejection.message);
    this.name = "LeadRejectedError";
    this.rejection = rejection;
  }
}
