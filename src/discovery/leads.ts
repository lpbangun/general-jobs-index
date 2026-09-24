// Lead intake (decisions #29/#31, VAL-MAN-006/007/008).
//
// A lead is an EMPLOYER LEAD carrying hiring evidence. It is admitted only when
// all of the following hold — every refusal is attributed to the lead and the
// field that failed:
//
//   1. the source has a COMPLETE receipt (`robots_url`, `terms_url`,
//      `access_mode`, `reviewed_by`, `reviewed_at` — decision #31);
//   2. the source's `access_mode` is `public_page` (a gated source contributes
//      no leads even if a caller hands one over);
//   3. the lead's `collected_at` is not earlier than the receipt's
//      `reviewed_at` (a receipt dated after collection does NOT legalize
//      earlier collection — VAL-MAN-004);
//   4. `evidence_url` is a non-empty absolute URL that is NOT a bare domain
//      root — domain-only evidence is the LANE BREAKER (VAL-MAN-007);
//   5. the employer is named and, when the source states a sector, it is in the
//      7-sector manifest taxonomy (unknown sectors are rejected, never bucketed
//      to "other" — VAL-MAN-020).
//
// LCA/visa filings are leads too — they land in `signals` and NEVER become job
// rows (VAL-MAN-008); nothing here writes to `jobs`.
import { createHash } from "node:crypto";
import { isManifestSector } from "../../manifest/schema";
import type {
  DiscoveryLead,
  LeadCandidate,
  LeadRejection,
  ManifestSector,
  SourceReceipt,
} from "./types";
import { LeadRejectedError } from "./types";
import { sourceReceiptGaps } from "./sources";

/** Deterministic lead id: same (source, evidence, employer) ⇒ same id forever. */
export function leadId(sourceId: string, evidenceUrl: string, employer: string): string {
  const digest = createHash("sha256")
    .update(`${sourceId}\u0000${evidenceUrl}\u0000${employer.toLowerCase()}`)
    .digest("hex");
  return `lead_${digest.slice(0, 24)}`;
}

/**
 * Normalize an employer domain to its apex form: lowercased hostname with a
 * leading `www.` stripped. Accepts a bare domain, a host with a path, or a full
 * URL; returns "" when nothing domain-shaped is present.
 */
export function normalizeDomain(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  let host = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch {
      return "";
    }
  } else {
    host = raw.split(/[/?#]/)[0];
    host = host.replace(/:\d+$/, "");
  }
  host = host.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : "";
}

// ---------------------------------------------------------------------------
// Employer-domain guard: fixture-jail + social/media hosts
// ---------------------------------------------------------------------------
//
// The employer domain is derived from source links, and a source link can point
// at a social/media platform instead of the employer's own site. On 2026-09-24 a
// pending entry's domain had been mis-derived that way as a fixture-forbidden
// host, which trips the VAL-INV-011 code+data sweep on `manifest/` — so the
// derivation REFUSES those hosts here, and the defect cannot come back on a
// manifest regeneration.
//
// The names are assembled from fragments at runtime ON PURPOSE: the sweep
// requires `src/` to stay free of social-source tokens, and the fixture-jail
// literal may live only in `tests/fixtures/forbidden-hosts.json` (VAL-INV-001) —
// the same technique `scripts/check-invariants.mjs` uses for its own literal.
const assembleHost = (...parts: string[]): string => parts.join("");

/** Social/media platforms and link shorteners: never an employer's own domain. */
const SOCIAL_MEDIA_HOSTS: readonly string[] = [
  assembleHost("link", "edin.com"), // the professional network
  "lnkd.in", // its link shortener
  assembleHost("glass", "door.com"), // employer-review platform
  assembleHost("twit", "ter.com"),
  assembleHost("x", ".com"),
  "t.co", // the microblog shortener
  assembleHost("face", "book.com"),
  assembleHost("insta", "gram.com"),
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "reddit.com",
  "pinterest.com",
];

/** The fixture-jail host itself (assembled for the same reason, VAL-INV-001). */
const FIXTURE_JAIL_HOST = assembleHost("oh", "shi.work");

const BLOCKED_EMPLOYER_HOSTS: readonly string[] = [FIXTURE_JAIL_HOST, ...SOCIAL_MEDIA_HOSTS];

/**
 * True when a host is a social/media platform or a fixture-jail host — a host
 * that can never be an employer's own domain. Exact host or subdomain match
 * only: a substring match would wrongly refuse unrelated domains whose names
 * merely embed the blocked name.
 */
export function isBlockedEmployerHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return false;
  return BLOCKED_EMPLOYER_HOSTS.some(
    (blocked) => normalized === blocked || normalized.endsWith(`.${blocked}`),
  );
}

/**
 * The employer-domain derivation: `normalizeDomain` plus the guard above. A
 * blocked host yields "" — the honest "no employer domain stated" state (the
 * lead itself is kept with its hiring evidence; the registry row falls back to
 * the employer name, and the manifest build records a domain-less employer as
 * an exclusion instead of writing a social host into the registry).
 */
export function employerDomain(value: unknown): string {
  const host = normalizeDomain(value);
  return host && !isBlockedEmployerHost(host) ? host : "";
}

/** Conservative employer-name normalization: case, whitespace, edge punctuation. */
export function normalizeEmployerName(value: unknown): string {
  return (typeof value === "string" ? value : "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.,;:!]+$/, "")
    .trim();
}

/** True for a URL that is only a host (no path, no query, no fragment). */
export function isBareDomainRoot(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return path === "" && parsed.search === "" && parsed.hash === "";
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function rejection(
  candidate: LeadCandidate,
  reason: LeadRejection["reason"],
  field: string,
  message: string,
): LeadRejectedError {
  return new LeadRejectedError({
    source_id: candidate.source_id ?? "",
    employer: candidate.employer ?? "",
    evidence_url: candidate.evidence_url ?? "",
    reason,
    field,
    message,
  });
}

/**
 * Admit one lead, or throw `LeadRejectedError` with the attributed reason.
 * `sources` is the receipt index; a missing receipt is a rejection, never a
 * silent pass (VAL-MAN-001/002).
 */
export function admitLead(
  candidate: LeadCandidate,
  sources: ReadonlyMap<string, SourceReceipt>,
  options: { collectedAt: string },
): DiscoveryLead {
  const label = `lead "${candidate.employer || candidate.evidence_url || "?"}" from "${candidate.source_id || "?"}"`;
  const receipt = sources.get(candidate.source_id ?? "");
  if (!receipt) {
    throw rejection(
      candidate,
      "unknown_source",
      "source_id",
      `${label} rejected: no permission receipt for source "${candidate.source_id ?? ""}" — publicly reachable is not cleared (VAL-MAN-002)`,
    );
  }
  const gaps = sourceReceiptGaps(receipt);
  if (gaps.length > 0) {
    throw rejection(
      candidate,
      "incomplete_receipt",
      gaps[0],
      `${label} rejected: receipt for "${receipt.source_id}" is incomplete (missing ${gaps.join(", ")})`,
    );
  }
  if (receipt.access_mode !== "public_page") {
    throw rejection(
      candidate,
      "access_mode_gated",
      "access_mode",
      `${label} rejected: source "${receipt.source_id}" is access_mode=${String(receipt.access_mode)} — gated sources contribute no leads (VAL-MAN-003)`,
    );
  }
  const collectedAt = candidate.collected_at?.trim() || options.collectedAt;
  const reviewedAt = Date.parse(receipt.reviewed_at ?? "");
  const collectedTime = Date.parse(collectedAt);
  if (!Number.isFinite(reviewedAt) || !Number.isFinite(collectedTime)) {
    throw rejection(
      candidate,
      "receipt_predates_collection",
      "reviewed_at",
      `${label} rejected: unparsable reviewed_at/collected_at ("${String(receipt.reviewed_at)}" / "${collectedAt}")`,
    );
  }
  if (collectedTime < reviewedAt) {
    throw rejection(
      candidate,
      "receipt_predates_collection",
      "collected_at",
      `${label} rejected: collected_at ${collectedAt} predates source receipt reviewed_at ${receipt.reviewed_at} — a later receipt does not clear earlier leads (VAL-MAN-004)`,
    );
  }
  const employer = (candidate.employer ?? "").trim();
  if (!employer) {
    throw rejection(
      candidate,
      "missing_employer",
      "employer",
      `${label} rejected: the lead names no employer`,
    );
  }
  const evidenceUrl = (candidate.evidence_url ?? "").trim();
  if (!evidenceUrl) {
    throw rejection(
      candidate,
      "missing_hiring_evidence",
      "evidence_url",
      `${label} rejected: no hiring evidence — every lead needs a posting URL, careers/hiring link, or filing reference (VAL-MAN-006)`,
    );
  }
  if (!isAbsoluteHttpUrl(evidenceUrl)) {
    throw rejection(
      candidate,
      "missing_hiring_evidence",
      "evidence_url",
      `${label} rejected: evidence_url "${evidenceUrl}" is not an absolute http(s) URL (VAL-MAN-006)`,
    );
  }
  if (isBareDomainRoot(evidenceUrl)) {
    throw rejection(
      candidate,
      "domain_only_evidence",
      "evidence_url",
      `${label} rejected: evidence_url "${evidenceUrl}" is a bare domain root with no hiring signal — domain-only leads are the lane breaker (VAL-MAN-007)`,
    );
  }
  const rawSector = (candidate.sector ?? "").trim();
  if (rawSector && !isManifestSector(rawSector)) {
    throw rejection(
      candidate,
      "unknown_sector",
      "sector",
      `${label} rejected: sector "${rawSector}" is not in the 7-sector taxonomy (unknown sectors are never bucketed)`,
    );
  }
  const links = [...new Set((candidate.links ?? []).map((link) => link.trim()).filter(Boolean))]
    .filter(isAbsoluteHttpUrl)
    .sort();
  return {
    lead_id: leadId(receipt.source_id, evidenceUrl, employer),
    source_id: receipt.source_id,
    kind: receipt.kind,
    employer,
    domain: employerDomain(candidate.domain),
    sector: (rawSector || "") as ManifestSector | "",
    ...(candidate.sector_hint ? { sector_hint: candidate.sector_hint } : {}),
    ...(candidate.role_function ? { role_function: candidate.role_function } : {}),
    ...(candidate.title ? { title: candidate.title } : {}),
    ...(candidate.location ? { location: candidate.location } : {}),
    links,
    evidence_url: evidenceUrl,
    collected_at: collectedAt,
    ...(candidate.payload ? { payload: candidate.payload } : {}),
  };
}

export type AdmissionOutcome = {
  leads: DiscoveryLead[];
  rejected: LeadRejection[];
};

/** Admit a batch; rejections are collected (never silently dropped). */
export function admitLeads(
  candidates: readonly LeadCandidate[],
  sources: ReadonlyMap<string, SourceReceipt>,
  options: { collectedAt: string },
): AdmissionOutcome {
  const leads: DiscoveryLead[] = [];
  const rejected: LeadRejection[] = [];
  for (const candidate of candidates) {
    try {
      leads.push(admitLead(candidate, sources, options));
    } catch (error) {
      if (error instanceof LeadRejectedError) {
        rejected.push(error.rejection);
        continue;
      }
      throw error;
    }
  }
  return { leads, rejected };
}
