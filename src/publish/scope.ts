// Redistribution scope resolution (decision #40; VAL-PUB-014/015).
//
// `exports/` may carry third-party description text ONLY for boards whose
// reviewed manifest entry grants `redistribution: "attribution"`. A board the
// resolved source does not name is WITHHELD (`metadata_only`): public JSON is not
// a redistribution grant, so the safe default never republishes text nobody
// granted.
//
// Source precedence — the same fallback rule the ingest runner uses (§6):
//   1. `manifest/boards.json` once the reviewed registry exists (M2+);
//   2. the checked-in M1 fixture scope file while it does not.
//
// Two input shapes are accepted, because the registry and the fixture are not
// the same document: a top-level ARRAY of manifest entries (the registry) and an
// object carrying a `boards` array of `{board_id, redistribution}` (the fixture).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths";

export type RedistributionScope = "attribution" | "metadata_only";

/** The scope of a board nobody granted anything for: descriptions are withheld. */
export const WITHHELD_SCOPE: RedistributionScope = "metadata_only";
/** The only scope that permits republishing a board's description text. */
export const ATTRIBUTION_SCOPE: RedistributionScope = "attribution";

/** The reviewed registry (M2 curates it; the publisher reads it when present). */
export const REGISTRY_MANIFEST_NAME = join("manifest", "boards.json");
/** The checked-in M1 fixture scope source (fixtures only, never a fetch list). */
export const FIXTURE_SCOPE_NAME = join("fixtures", "publish-scopes.json");

export class ScopeSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeSourceError";
  }
}

export type ScopeOrigin = "registry" | "fixture-scopes";

export type ScopeSource = {
  /** Where the scopes came from (surfaced in the publish receipt + logs). */
  path: string;
  origin: ScopeOrigin;
  scopes: Map<string, RedistributionScope>;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** One board's scope from an entry that may or may not carry the field. */
function scopeOfEntry(entry: Record<string, unknown>, label: string): [string, RedistributionScope] | null {
  const boardId = entry.board_id;
  if (typeof boardId !== "string" || !boardId.trim()) return null;
  const declared = entry.redistribution;
  if (declared === undefined || declared === null) return [boardId.trim(), WITHHELD_SCOPE];
  if (declared !== ATTRIBUTION_SCOPE && declared !== WITHHELD_SCOPE) {
    throw new ScopeSourceError(
      `${label} declares an unknown redistribution "${String(declared)}" for board ${boardId.trim()}.`,
    );
  }
  return [boardId.trim(), declared as RedistributionScope];
}

/**
 * Parse a scope source document into a `board_id -> scope` map.
 *
 * A malformed redistribution value is a hard error: silently widening (or
 * narrowing) the republish grant would be worse than refusing to publish. A
 * board without the field is withheld, never assumed.
 */
export function parseScopeSource(raw: unknown, label: string): Map<string, RedistributionScope> {
  const entries = Array.isArray(raw)
    ? raw
    : Array.isArray(record(raw)?.boards)
      ? (record(raw)?.boards as unknown[])
      : null;
  if (!entries) {
    throw new ScopeSourceError(
      `${label} must be a manifest array or an object with a "boards" array.`,
    );
  }
  const scopes = new Map<string, RedistributionScope>();
  for (const value of entries) {
    const entry = record(value);
    if (!entry) throw new ScopeSourceError(`${label} contains a non-object board entry.`);
    const parsed = scopeOfEntry(entry, label);
    if (parsed) scopes.set(parsed[0], parsed[1]);
  }
  return scopes;
}

/** Read + parse a scope source file (a missing file is an error, never empty). */
export function loadScopeSource(path: string): Map<string, RedistributionScope> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ScopeSourceError(`Scope source not found: ${path}.`);
  }
  return parseScopeSource(JSON.parse(raw) as unknown, path);
}

export type ResolveScopeOptions = {
  root?: string;
  /** Injectable existence check (tests). */
  exists?: (path: string) => boolean;
};

/**
 * Resolve the scope source for a publish: the reviewed registry when it exists,
 * otherwise the checked-in fixture scope file. Returns null when neither exists —
 * every board is then withheld (still a successful publish, just a conservative
 * one).
 */
export function resolveScopeSource(options: ResolveScopeOptions = {}): ScopeSource | null {
  const root = options.root ?? REPO_ROOT;
  const exists = options.exists ?? existsSync;
  const registry = join(root, REGISTRY_MANIFEST_NAME);
  if (exists(registry)) {
    return { path: registry, origin: "registry", scopes: loadScopeSource(registry) };
  }
  const fixture = join(root, FIXTURE_SCOPE_NAME);
  if (exists(fixture)) {
    return { path: fixture, origin: "fixture-scopes", scopes: loadScopeSource(fixture) };
  }
  return null;
}

/** The scope that governs one board's export row (unknown boards are withheld). */
export function scopeForBoard(
  scopes: ReadonlyMap<string, RedistributionScope> | undefined,
  boardId: string,
): RedistributionScope {
  return scopes?.get(boardId) ?? WITHHELD_SCOPE;
}
