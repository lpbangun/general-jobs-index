// Answer shapes (contract section 9) and the outside things the router is handed.
export type Place = string // a partition name
export interface Common { next_step: string; index_built_at: string; source_snapshot_at: string; stale_warning?: string }
export interface Job { title: string; employer: string; place: string; posted: string; date_only: boolean; redated: boolean; state_inferred: boolean
  remote: boolean; hybrid: boolean; type: 'full'|'part'|'contract'|'temporary'|'intern'|'not stated'; pay: string | null
  source: string; url: string; postings: number; also: string[]          // posted: YYYY-MM-DD, or with THH:MMZ when a time is known
  earlier_postings: number | null                                        // earlier URLs now gone; null: cannot tell; 0: none seen since earlier_postings_since
  listed_in: { towns: number; states: number }                           // at least; same employer and title
  details: { pay: Detail; location: Detail; duties: Detail } }
export type Detail = 'stated' | 'not stated' | 'not checked'             // not checked: we could not tell
export interface SearchResult extends Common { jobs: Job[]; next_cursor: string | null; earlier_postings_since: string  // YYYY-MM-DD
  counts: { matches: number; by_title: { title: string; matches: number }[]; type_not_stated: number; town_unknown: number; state_unknown_in_index: number }
  held_back: { employer: string; count: number }[]
  filters_not_applied: { filter: string; reason: string }[]              // e.g. near, for REMOTE
  not_covered: string[] }                                                // fixed sentences plus any that apply to this search
export interface EmployersResult extends Common { employers: { name: string; state: Place; matching_jobs: number; newest_match: string
  rows_in_state: number; jobs_link: string | null; summary: string }[]; not_covered: string[] }
export interface CheckResult extends Common { results: { url: string; status: 'open'|'closed'|'unknown'; reason: string; checked_at: string | null   // null: the posting was not requested
  title?: string; posted?: string; closes?: string; text?: string }[] }
export interface RecipesResult extends Common { recipes: { site: string; label: string; url: string; note: string }[] }
export interface TitlesResult extends Common { titles: { title: string; related: string[] }[] }

export type JobType = Exclude<Job["type"], "not stated">;
export type ErrorCode = "bad_input" | "split_request" | "index_changed" | "unavailable";

/** The only error that reaches a caller. Anything else is reported as `unavailable`. */
export class RouterError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly next_step: string) {
    super(message);
    this.name = "RouterError";
  }
}

export interface Clock {
  /** Milliseconds since 1970, UTC. */
  now(): number;
}

/** Reads one published index file, e.g. `c/OH.bin`. Null when the file does not exist. */
export interface AssetReader {
  read(path: string): Promise<ArrayBuffer | null>;
}

/** The Cloudflare rate-limit binding, as used here. */
export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
