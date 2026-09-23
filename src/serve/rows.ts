// Job row projection: ONE shape for search rows and job-detail payloads, so the
// two surfaces can never disagree (VAL-API-018/031).
//
// Compact (default) keeps the summary at most 220 characters, appending "…" when
// it had to cut, and never carries `description`. `fields=full` serves the full
// stored summary plus the stored description. Everything else — identity, the
// provenance sextet, freshness, geography — is identical in both modes.
export const SUMMARY_LIMIT = 220;

/** Columns every projection reads (kept in one place; D1 returns snake_case). */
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
};

export type RowFields = "compact" | "full";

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
  const projected: Record<string, unknown> = {
    id: row.id,
    title: row.title,
    summary: fields === "full" ? (row.summary ?? "") : compactSummary(row.summary),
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
    published_at: row.published_at ?? null,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    last_verified_at: row.last_verified_at,
  };
  if (fields === "full") {
    projected.description = row.description ?? null;
  }
  return projected;
}
