// Job row projection: ONE shape for search rows and job-detail payloads, so the
// two surfaces can never disagree (VAL-API-018/031).
//
// Compact (default) keeps the summary at most 220 characters, appending "…" when
// it had to cut, and never carries `description`. `fields=full` serves the full
// stored summary and description except for metadata-only board receipts:
// manifest, reviewed discovery and admission-policy receipts all protect text.
// Legacy rows retain text only when their current receipt does not restrict it.
import { sourceAttribution, type SourceAttribution } from "../discovery/source-attribution";

export const SUMMARY_LIMIT = 220;

/** Canonical job columns selected for API projections (D1 returns snake_case). */
export const JOB_COLUMNS = [
  "id",
  "title",
  "summary",
  "description",
  "location",
  "remote_status",
  "employment_type",
  "role_family",
  "sector",
  "status",
  "closed_at",
  "compensation",
  "canonical_url",
  "apply_url",
  "provider",
  "board_id",
  "evidence_url",
  "parser_version",
  "snapshot_run_id",
  "geography_status",
  "published_at",
  "first_seen_at",
  "last_seen_at",
  "last_verified_at",
] as const;

/** The stored row as D1 returns it. */
export type JobRow = {
  id: string;
  title: string;
  summary: string | null;
  description: string | null;
  location: string;
  remote_status: string;
  employment_type: string;
  role_family: string;
  sector: string;
  status: string;
  closed_at: string | null;
  compensation: string;
  canonical_url: string;
  apply_url: string;
  provider: string;
  board_id: string;
  evidence_url: string;
  parser_version: string;
  snapshot_run_id: string;
  geography_status: string;
  published_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  last_verified_at: string;
  /** Selected from the current policy-derived board receipt, not the jobs table. */
  policy_derived_metadata_only?: number;
  source_attribution_json?: string | null;
  /** Selected only for explicit freshness modes, using the shared coverage predicate. */
  currently_verified_open?: number;
};

/** Source-backed rights predicate shared by job and change API projections. */
export const POLICY_DERIVED_METADATA_ONLY_SQL = `EXISTS (
  SELECT 1 FROM discovery_board_receipts AS policy_board
  WHERE policy_board.provider=jobs.provider AND policy_board.board_id=jobs.board_id
    AND (policy_board.receipt_origin='admission_policy'
      OR CASE WHEN json_valid(policy_board.receipt_json)
           THEN json_extract(policy_board.receipt_json, '$.redistribution')
           ELSE 'metadata_only' END = 'metadata_only')
)`;

/** Credit the admitted discovery lead, not an invented original source for every canonical posting. */
export const SOURCE_ATTRIBUTION_SQL = `(SELECT json_object(\'source_id\', admission.source_id, \'url\', candidate.evidence_url)
  FROM discovery_admissions AS admission JOIN discovery_candidates AS candidate
    ON candidate.provider=admission.provider AND candidate.board_id=admission.board_id
      AND candidate.source_id=admission.source_id AND candidate.domain=admission.employer_domain
  WHERE admission.provider=jobs.provider AND admission.board_id=jobs.board_id
    AND admission.cohort=\'net_new\' AND candidate.admission_state=\'admitted\'
  ORDER BY candidate.candidate_id LIMIT 1)`;

export function projectedSourceAttribution(raw: string | null | undefined): SourceAttribution | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { source_id?: unknown; url?: unknown };
    return sourceAttribution(parsed?.source_id, parsed?.url);
  } catch { return null; }
}

export type RowFields = "compact" | "full";

/** Conservative read-side qualification; never changes the ported storage gate. */
export const CONFIRMED_US_CONDITION = "jobs.geography_status IN ('us_location','remote_us')";
export function usEligibility(geographyStatus: string): "confirmed" | "unknown" {
  return geographyStatus === "us_location" || geographyStatus === "remote_us" ? "confirmed" : "unknown";
}

/**
 * Compact summary: at most 220 characters, "…" tail when it had to cut.
 * The ellipsis is inside the 220-character budget, so the served summary is
 * never longer than the documented limit.
 */
export function compactSummary(value: string | null): string {
  const text = value ?? "";
  if (text.length <= SUMMARY_LIMIT) return text;
  return `${text.slice(0, SUMMARY_LIMIT - 1)}…`;
}

/** Project a stored job row into its API representation. */
export function projectJobRow(row: JobRow, fields: RowFields): Record<string, unknown> {
  const policyDerivedMetadataOnly = row.policy_derived_metadata_only === 1;
  const projected: Record<string, unknown> = {
    id: row.id,
    title: row.title,
    summary: policyDerivedMetadataOnly ? "" :
      fields === "full" ? (row.summary ?? "") : compactSummary(row.summary),
    location: row.location,
    remote_status: row.remote_status,
    employment_type: row.employment_type,
    role_family: row.role_family,
    sector: row.sector,
    status: row.status,
    closed_at: row.closed_at ?? null,
    compensation: row.compensation,
    canonical_url: row.canonical_url,
    apply_url: row.apply_url,
    provider: row.provider,
    board_id: row.board_id,
    evidence_url: row.evidence_url,
    parser_version: row.parser_version,
    snapshot_run_id: row.snapshot_run_id,
    geography_status: row.geography_status,
    us_eligibility: usEligibility(row.geography_status),
    published_at: row.published_at ?? null,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    last_verified_at: row.last_verified_at,
  };
  const attribution = projectedSourceAttribution(row.source_attribution_json);
  if (attribution) projected.discovery_source = attribution;
  if (fields === "full" && !policyDerivedMetadataOnly) {
    projected.description = row.description ?? null;
  }
  return projected;
}
