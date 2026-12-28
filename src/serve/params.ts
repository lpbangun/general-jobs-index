// Search-surface parameter handling (architecture.md §10; decisions #2, #3, #5,
// #6, #7, #8, #9, #10).
//
// Two rules shape this module:
//
//   * the allowlist is STRICT — a parameter outside the known names makes the
//     whole request a 400, never a silently ignored filter; and
//   * facet vocabularies are DATA. `role_family`, `sector`, `remote_status` and
//     `employment_type` are accepted when the value exists in the index (or, for
//     the two taxonomies, in the ported taxonomy tables) — a new role family,
//     sector or employment type therefore needs DATA only, never code on the
//     query path (VAL-INV-014).
//
// Facet values are matched VERBATIM against the stored column (the value the row
// reports back). The accepted vocabulary is deliberately a little wider than the
// stored spelling so that the canonical `full_time` / `remote` / `healthcare`
// forms are understood; matching stays exact so "what filtered the row" and
// "what the row reports" can never diverge (VAL-API-018).
import { ROLE_FAMILIES } from "../lib/job-normalization";
import type { AtsProvider } from "../lib/provider-types";
import { SECTOR_TAXONOMY } from "../lib/types";

/** Strict search allowlist; freshness is an opt-in extension to the frozen default. */
export const SEARCH_PARAMS = [
  "q",
  "limit",
  "cursor",
  "role_family",
  "sector",
  "remote_status",
  "employment_type",
  "provider",
  "board_id",
  "status",
  "new_since",
  "location",
  "fields",
  "freshness",
  "us_eligibility",
] as const;

export type SearchParam = (typeof SEARCH_PARAMS)[number];

/** Maximum `q` length (decision #10). */
export const MAX_QUERY_LENGTH = 512;
/** Default and maximum page size (decision #2). */
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export type SearchStatus = "open" | "closed" | "all";
export type SearchFields = "compact" | "full";

/** Facet parameters whose accepted vocabulary includes the values in the index. */
export const OPEN_VOCABULARY_PARAMS = [
  "role_family",
  "sector",
  "remote_status",
  "employment_type",
] as const;
export type OpenVocabularyParam = (typeof OPEN_VOCABULARY_PARAMS)[number];

export type SearchFacets = {
  roleFamily: string | null;
  sector: string | null;
  remoteStatus: string | null;
  employmentType: string | null;
  provider: string | null;
  boardId: string | null;
  location: string | null;
};

export type SearchQuery = {
  /** Trimmed user query; `null` means browse (absent/empty/whitespace). */
  q: string | null;
  limit: number;
  /** Row offset decoded from the `v2.jobs.N` cursor (0 for the first page). */
  offset: number;
  status: SearchStatus;
  fields: SearchFields;
  /** Absent preserves the frozen ordering; first ranks fresh before stale, only excludes stale. */
  freshness?: "first" | "only";
  /** Independent of lifecycle/freshness; absent retains unknown rows. */
  usEligibility?: "confirmed" | "unknown";
  newSince: string | null;
  facets: SearchFacets;
};

export type ParamFailure = { code: string; message: string };
export type ParamParse = { ok: true; query: SearchQuery } | { ok: false; failure: ParamFailure };

const ATS_PROVIDERS: readonly AtsProvider[] = [
  "ashby",
  "greenhouse",
  "lever",
  "workable",
  "recruitee",
  "personio",
  "smartrecruiters",
  "structured",
  "manual",
];

/** Canonical filter spellings understood without consulting the index. */
const REMOTE_STATUS_VALUES = ["remote", "hybrid", "onsite", "see posting"];
const EMPLOYMENT_TYPE_VALUES = [
  "full-time",
  "part-time",
  "contract",
  "temporary",
  "internship",
  "seasonal",
  "per-diem",
  "see posting",
];

/** `board_id` sanitizer, ported verbatim from detection (decision #30). */
const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
/** Search cursors are `v2.jobs.N` (decision #3). */
const CURSOR_PATTERN = /^v2\.jobs\.([0-9]{1,9})$/;
const LOCATION_MAX_LENGTH = 120;

/**
 * Vocabulary key: case-, separator- and punctuation-insensitive form used to
 * compare a filter value with the canonical/taxonomy spelling (`full_time`,
 * `Full-time` and `full time` share one key).
 */
export function vocabularyKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The static vocabulary a facet accepts before the index is consulted. */
export function staticVocabulary(param: OpenVocabularyParam): readonly string[] {
  if (param === "role_family") return ROLE_FAMILIES;
  if (param === "sector") return SECTOR_TAXONOMY;
  if (param === "remote_status") return REMOTE_STATUS_VALUES;
  return EMPLOYMENT_TYPE_VALUES;
}

/**
 * Is `value` an acceptable facet value?
 *
 * Accepted when its vocabulary key matches a static vocabulary entry OR (for the
 * open vocabularies) a value that exists in the index. Matching itself stays
 * verbatim — this only decides 400 vs 200.
 */
export function facetValueAllowed(
  param: OpenVocabularyParam,
  value: string,
  indexValues: readonly string[] = [],
): boolean {
  const key = vocabularyKey(value);
  if (!key) return false;
  const known = staticVocabulary(param).some((entry) => vocabularyKey(entry) === key);
  if (known) return true;
  return indexValues.some((entry) => vocabularyKey(entry) === key);
}

function failure(code: string, message: string): ParamParse {
  return { ok: false, failure: { code, message } };
}

/**
 * Parse + validate the search query string.
 *
 * Every validation that needs no database happens here: the allowlist, the
 * `limit`/`cursor`/`fields`/`status`/`provider`/`board_id`/`new_since` rules and
 * the `q` length gate. The open facet vocabularies are checked by the caller,
 * which has the index at hand (`facetValueAllowed`).
 */
export function parseSearchParams(url: URL): ParamParse {
  const params = url.searchParams;
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!(SEARCH_PARAMS as readonly string[]).includes(key)) {
      return failure("unknown_parameter", `Unknown query parameter "${key}".`);
    }
    if (seen.has(key)) {
      return failure("unknown_parameter", `Query parameter "${key}" was supplied more than once.`);
    }
    seen.add(key);
  }

  const read = (name: SearchParam): string | null => params.get(name);

  // `q` — optional; absent/empty/whitespace browses; > 512 chars is a 400.
  const rawQuery = read("q");
  const q = rawQuery === null ? null : rawQuery.trim();
  if (q !== null && q.length > MAX_QUERY_LENGTH) {
    return failure(
      "invalid_q",
      `The q parameter must be at most ${MAX_QUERY_LENGTH} characters.`,
    );
  }

  // `limit` — integer 1..100, default 20.
  const rawLimit = read("limit");
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^[0-9]{1,9}$/.test(rawLimit)) {
      return failure("invalid_limit", "The limit parameter must be an integer between 1 and 100.");
    }
    limit = Number(rawLimit);
    if (limit < 1 || limit > MAX_LIMIT) {
      return failure("invalid_limit", "The limit parameter must be an integer between 1 and 100.");
    }
  }

  // `cursor` — `v2.jobs.N`; malformed/wrong-version cursors are a 400 (never a
  // silent restart at page 1).
  const rawCursor = read("cursor");
  let offset = 0;
  if (rawCursor !== null) {
    const match = CURSOR_PATTERN.exec(rawCursor);
    if (!match) {
      return failure("invalid_cursor", "The cursor parameter must be a v2.jobs.N cursor.");
    }
    offset = Number(match[1]);
  }

  // `status` — open|closed|all, default open.
  const rawStatus = read("status");
  let status: SearchStatus = "open";
  if (rawStatus !== null) {
    const normalized = rawStatus.trim().toLowerCase();
    if (normalized !== "open" && normalized !== "closed" && normalized !== "all") {
      return failure("invalid_parameter", 'The status parameter must be "open", "closed" or "all".');
    }
    status = normalized;
  }

  // `fields` — only `full` (else 400); absent means the compact representation.
  const rawFields = read("fields");
  let fields: SearchFields = "compact";
  if (rawFields !== null) {
    if (rawFields !== "full") {
      return failure("invalid_parameter", 'The fields parameter accepts only "full".');
    }
    fields = "full";
  }

  const rawFreshness = read("freshness");
  if (rawFreshness !== null && rawFreshness !== "first" && rawFreshness !== "only") {
    return failure("invalid_parameter", 'The freshness parameter accepts only "first" or "only".');
  }

  const rawUsEligibility = read("us_eligibility");
  if (rawUsEligibility !== null && rawUsEligibility !== "confirmed" && rawUsEligibility !== "unknown") {
    return failure("invalid_parameter", 'The us_eligibility parameter accepts only "confirmed" or "unknown".');
  }

  // `new_since` — ISO-8601; compared strictly greater against first_seen_at.
  const rawNewSince = read("new_since");
  let newSince: string | null = null;
  if (rawNewSince !== null) {
    const parsed = Date.parse(rawNewSince);
    if (!Number.isFinite(parsed)) {
      return failure("invalid_parameter", "The new_since parameter must be an ISO-8601 timestamp.");
    }
    newSince = new Date(parsed).toISOString();
  }

  // `provider` — the ported ATS provider union (case-insensitive input).
  const rawProvider = read("provider");
  let provider: string | null = null;
  if (rawProvider !== null) {
    const normalized = rawProvider.trim().toLowerCase();
    if (!(ATS_PROVIDERS as readonly string[]).includes(normalized)) {
      return failure("invalid_parameter", `Unknown provider "${rawProvider}".`);
    }
    provider = normalized;
  }

  // `board_id` — the ported board-id sanitizer (decision #30).
  const rawBoardId = read("board_id");
  let boardId: string | null = null;
  if (rawBoardId !== null) {
    if (!BOARD_ID_PATTERN.test(rawBoardId)) {
      return failure("invalid_parameter", `Invalid board_id "${rawBoardId}".`);
    }
    boardId = rawBoardId;
  }

  // `location` — substring match on the stored location.
  const rawLocation = read("location");
  let location: string | null = null;
  if (rawLocation !== null) {
    const trimmed = rawLocation.trim();
    if (!trimmed || trimmed.length > LOCATION_MAX_LENGTH) {
      return failure(
        "invalid_parameter",
        `The location parameter must be 1..${LOCATION_MAX_LENGTH} characters.`,
      );
    }
    location = trimmed;
  }

  // Open facet vocabularies: shape check only (the caller checks membership).
  const openFacet = (name: OpenVocabularyParam): string | null => {
    const value = read(name);
    if (value === null) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 120) return null;
    return trimmed;
  };
  const roleFamily = openFacet("role_family");
  const sector = openFacet("sector");
  const remoteStatus = openFacet("remote_status");
  const employmentType = openFacet("employment_type");
  for (const [name, value] of [
    ["role_family", roleFamily],
    ["sector", sector],
    ["remote_status", remoteStatus],
    ["employment_type", employmentType],
  ] as const) {
    if (read(name) !== null && value === null) {
      return failure("invalid_parameter", `Invalid ${name} value.`);
    }
  }

  return {
    ok: true,
    query: {
      q: q ? q : null,
      limit,
      offset,
      status,
      fields,
      ...(rawFreshness === null ? {} : { freshness: rawFreshness }),
      ...(rawUsEligibility === null ? {} : { usEligibility: rawUsEligibility }),
      newSince,
      facets: { roleFamily, sector, remoteStatus, employmentType, provider, boardId, location },
    },
  };
}
