// Ingest manifest (architecture.md §6/§7): the board registry the runner reads.
//
// The manifest is DATA with receipts. Two rules are load-bearing here:
//
//   * only `review_status === "approved"` entries are ever selected for fetching
//     (decision #25 — `pending`/`retired` boards are NEVER auto-ingested;
//     VAL-LIFE-050 / VAL-INV-008), and
//   * after a cycle the runner writes `last_fetched_at`/`last_status` back into
//     the manifest file, committed as evidence (decision #54).
//
// Full entry validation (permission receipts, board-id sanitizer, provider/sector
// enums) lives in `manifest/validate.mjs` (M2). This module enforces only what
// the runner needs to make an honest attempt and to refuse an unusable entry.
import { readFileSync, writeFileSync } from "node:fs";
import type { AtsProvider } from "../lib/provider-types";

/** Review states of a manifest entry (decision #29..#38; schema.ts mirrors this). */
export type BoardReviewStatus = "approved" | "pending" | "retired";

/** Statuses of a per-board run receipt — the ONE `board_runs` enum (§4.1). */
export type BoardRunStatus = "ok" | "failed" | "partial" | "skipped" | "quarantined";

/** Providers with a canonical endpoint; `manual` sources are never fetched. */
const FETCHABLE_PROVIDERS: readonly AtsProvider[] = [
  "ashby",
  "greenhouse",
  "lever",
  "workable",
  "recruitee",
  "personio",
  "smartrecruiters",
  "structured",
];

/**
 * OFFLINE fixture declaration (M1 only): where this board's payload comes from
 * inside the fixture jail, so a local cycle needs no network.
 *
 * `payloads` is a payload HISTORY replayed in order inside one board refresh —
 * the last payload is the cycle's, the earlier ones are replayed as baseline
 * refreshes (that is how the M1 fixture lifecycle reaches its confirmed closes
 * and its tied `job_closed` timestamps in a single invocation). `status`
 * declares a permanent HTTP failure instead of a payload, and
 * `fail_run_key_prefixes` makes the board fail in the cycles whose run key
 * starts with one of the prefixes (the contract's `test:fail:*` freshness-hold
 * scenario: the board under test must not be refreshed successfully in that
 * cycle). Real boards never carry this key.
 *
 * `payloads_by_run` selects a DIFFERENT history for cycles whose run key starts
 * with one of its keys (first match wins, the same prefix rule as
 * `fail_run_key_prefixes`); it is how the fixture lifecycle serves a later
 * cycle the board's current state instead of replaying the whole history (the
 * read surfaces' second-cycle scenarios: a board that must not reopen what it
 * closed, and a board whose payload adds a new posting). A run key that matches
 * no entry replays `payloads`.
 */
export type FixtureDeclaration = {
  payloads?: string[];
  payloads_by_run?: Record<string, string[]>;
  status?: number;
  fail_run_key_prefixes?: string[];
};

export type ManifestBoard = {
  employer: string;
  domain: string;
  sector: string;
  careers_url: string;
  provider: AtsProvider;
  board_id: string;
  geography?: string;
  permission?: Record<string, unknown>;
  redistribution?: string;
  rate_limit?: { max_rps?: number; honor_retry_after?: boolean };
  review_status: BoardReviewStatus;
  discovery?: { kind: string; evidence_url: string };
  /** Fixture-jail payload source (fixtures only; absent on real boards). */
  fixture?: FixtureDeclaration;
  /** Written back by the runner after each cycle (decision #54). */
  last_fetched_at?: string | null;
  last_status?: string | null;
};

/** A board the cycle deliberately did not fetch, with its reason recorded. */
export type SkippedBoard = {
  board_id: string;
  employer: string;
  review_status: BoardReviewStatus;
  status: "skipped";
  reason: "not_approved";
};

export type ManifestSelection = {
  approved: ManifestBoard[];
  skipped: SkippedBoard[];
};

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function requireText(entry: Record<string, unknown>, field: string, index: number): string {
  const value = entry[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new ManifestError(`Manifest entry ${index} is missing a non-empty "${field}".`);
  }
  return value.trim();
}

/** Validate one `payloads_by_run` entry list (same shape as `payloads`). */
function parsePayloadList(value: unknown, index: number, field: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new ManifestError(`Manifest entry ${index} has an empty or malformed fixture ${field}.`);
  }
  return value.map((item) => (item as string).trim());
}

/** Validate an entry's fixture-jail declaration (absent on real boards). */
function parseFixtureDeclaration(value: unknown, index: number): FixtureDeclaration | undefined {
  if (value === undefined || value === null) return undefined;
  const declaration = record(value);
  const status = declaration.status;
  const payloads = declaration.payloads;
  const payloadsByRun = declaration.payloads_by_run;
  const failPrefixes = declaration.fail_run_key_prefixes;
  if (status !== undefined && (payloads !== undefined || payloadsByRun !== undefined)) {
    throw new ManifestError(
      `Manifest entry ${index} declares both fixture status and fixture payloads.`,
    );
  }
  const prefixes = (() => {
    if (failPrefixes === undefined) return undefined;
    if (
      !Array.isArray(failPrefixes) ||
      !failPrefixes.length ||
      failPrefixes.some((item) => typeof item !== "string" || !item.trim())
    ) {
      throw new ManifestError(
        `Manifest entry ${index} has an empty or malformed fixture fail_run_key_prefixes list.`,
      );
    }
    return failPrefixes.map((item) => (item as string).trim());
  })();
  const runScopedPayloads = (() => {
    if (payloadsByRun === undefined) return undefined;
    if (
      typeof payloadsByRun !== "object" ||
      payloadsByRun === null ||
      Array.isArray(payloadsByRun)
    ) {
      throw new ManifestError(
        `Manifest entry ${index} has a malformed fixture payloads_by_run declaration.`,
      );
    }
    const entries = Object.entries(payloadsByRun as Record<string, unknown>);
    if (!entries.length) {
      throw new ManifestError(
        `Manifest entry ${index} has an empty fixture payloads_by_run declaration.`,
      );
    }
    const scoped: Record<string, string[]> = {};
    for (const [prefix, list] of entries) {
      if (!prefix.trim()) {
        throw new ManifestError(
          `Manifest entry ${index} has an empty run-key prefix in payloads_by_run.`,
        );
      }
      scoped[prefix.trim()] = parsePayloadList(list, index, `payloads_by_run["${prefix.trim()}"]`);
    }
    return scoped;
  })();
  if (status !== undefined) {
    if (!Number.isInteger(status) || (status as number) < 400 || (status as number) > 599) {
      throw new ManifestError(
        `Manifest entry ${index} has an invalid fixture status "${String(status)}".`,
      );
    }
    return { status: status as number, ...(prefixes ? { fail_run_key_prefixes: prefixes } : {}) };
  }
  if (payloads !== undefined || runScopedPayloads !== undefined) {
    return {
      ...(payloads !== undefined
        ? { payloads: parsePayloadList(payloads, index, "payload list") }
        : {}),
      ...(runScopedPayloads !== undefined ? { payloads_by_run: runScopedPayloads } : {}),
      ...(prefixes ? { fail_run_key_prefixes: prefixes } : {}),
    };
  }
  if (prefixes) return { fail_run_key_prefixes: prefixes };
  throw new ManifestError(
    `Manifest entry ${index} has a fixture declaration with neither payloads nor status.`,
  );
}

/**
 * Parse a manifest array. Entries are taken as-is (the manifest carries its own
 * receipts); only the fields the runner depends on are checked, and a broken
 * entry is a hard error rather than a silent skip — an unreadable manifest must
 * never look like "nothing to fetch".
 */
export function parseManifest(raw: unknown): ManifestBoard[] {
  if (!Array.isArray(raw)) throw new ManifestError("Manifest must be a JSON array of boards.");
  return raw.map((value, index) => {
    const entry = record(value);
    const provider = requireText(entry, "provider", index);
    if (!FETCHABLE_PROVIDERS.includes(provider as AtsProvider)) {
      throw new ManifestError(`Manifest entry ${index} has an unusable provider "${provider}".`);
    }
    const reviewStatus = requireText(entry, "review_status", index);
    if (reviewStatus !== "approved" && reviewStatus !== "pending" && reviewStatus !== "retired") {
      throw new ManifestError(
        `Manifest entry ${index} has an unknown review_status "${reviewStatus}".`,
      );
    }
    return {
      ...(entry as unknown as ManifestBoard),
      employer: requireText(entry, "employer", index),
      domain: requireText(entry, "domain", index),
      sector: requireText(entry, "sector", index),
      careers_url: requireText(entry, "careers_url", index),
      provider: provider as AtsProvider,
      board_id: requireText(entry, "board_id", index),
      review_status: reviewStatus,
      fixture: parseFixtureDeclaration(entry.fixture, index),
    };
  });
}

export function loadManifest(path: string): ManifestBoard[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ManifestError(
      `Manifest not found: ${path}. Pass --manifest <path> (M2 curates manifest/boards.json).`,
    );
  }
  return parseManifest(JSON.parse(raw) as unknown);
}

/**
 * THE approved-only gate (decision #25, VAL-LIFE-050 / VAL-INV-008).
 *
 * This is the only selection path the runner uses: a board that is not
 * `approved` is recorded as `skipped`/`not_approved` and is never fetched, never
 * receipted in `board_runs`, and never written to the database.
 */
export function selectApprovedBoards(entries: ManifestBoard[]): ManifestSelection {
  const approved: ManifestBoard[] = [];
  const skipped: SkippedBoard[] = [];
  for (const entry of entries) {
    if (entry.review_status === "approved") {
      approved.push(entry);
    } else {
      skipped.push({
        board_id: entry.board_id,
        employer: entry.employer,
        review_status: entry.review_status,
        status: "skipped",
        reason: "not_approved",
      });
    }
  }
  return { approved, skipped };
}

/**
 * Apply the cycle outcome to the manifest entries (decision #54).
 *
 * Only attempted (approved) boards are touched; a board the cycle did not
 * attempt keeps its previous bookkeeping, and an entry the runner never saw is
 * left byte-identical. `last_status` is the receipt status — never an optimistic
 * rewrite of a failed attempt.
 */
export function applyManifestWriteBack(
  entries: ManifestBoard[],
  outcomes: ReadonlyMap<string, { last_fetched_at: string; last_status: BoardRunStatus }>,
): ManifestBoard[] {
  return entries.map((entry) => {
    const outcome = outcomes.get(entry.board_id);
    if (!outcome) return entry;
    return {
      ...entry,
      last_fetched_at: outcome.last_fetched_at,
      last_status: outcome.last_status,
    };
  });
}

/** Write the manifest back as reviewed data: 2-space JSON, one trailing newline. */
export function writeManifest(path: string, entries: ManifestBoard[]): void {
  writeFileSync(path, `${JSON.stringify(entries, null, 2)}\n`);
}
