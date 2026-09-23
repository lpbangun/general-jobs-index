// Test-only helpers for the ingest-runner tests (not ported files): a
// fixture-serving fetch stub, the manifest fixture loader, and the full-database
// dump used to prove a replay (or a quarantine) mutated nothing.
//
// Tests never touch the network: the runner is handed an explicit stub fetcher,
// and the global fetch-thrower jail stays armed for anything that forgot to.
import type { D1Driver } from "../../src/db/d1-driver";
import { parseManifest, type ManifestBoard } from "../../src/ingest/manifest";
import { readFixtureJson, readFixtureText } from "./fixtures";
import { requestUrl, type FetchInput } from "./fetch-jail";

export type StubRoute = { match: string; respond: () => Response | Promise<Response> };

export type FixtureStub = {
  fetcher: typeof fetch;
  /** Every URL the stub was asked for, in call order. */
  calls: string[];
  /** How many calls included this URL substring. */
  countFor(substring: string): number;
};

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function fixtureJsonResponse(relativePath: string, status = 200): Response {
  return new Response(readFixtureText(relativePath), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A stub `fetcher` serving fixture routes. The default fallback answers 404 with
 * a body naming the URL, so an unexpected request shows up in the receipt rather
 * than hanging.
 */
export function createStubFetcher(
  routes: ReadonlyArray<StubRoute>,
  fallback: (url: string) => Response | Promise<Response> = (url) =>
    new Response(`no stub route for ${url}`, { status: 404 }),
): FixtureStub {
  const calls: string[] = [];
  const fetcher = (async (input: FetchInput) => {
    const url = requestUrl(input);
    calls.push(url);
    const route = routes.find((candidate) => url.includes(candidate.match));
    return route ? await route.respond() : await fallback(url);
  }) as typeof fetch;
  return {
    fetcher,
    calls,
    countFor: (substring: string) => calls.filter((url) => url.includes(substring)).length,
  };
}

/** Load a manifest fixture through the real parser (so the gate is exercised). */
export function manifestFixture(relativePath: string): ManifestBoard[] {
  return parseManifest(readFixtureJson(relativePath));
}

export type RunStateDump = Record<string, string>;

const DUMPED_TABLES = [
  "jobs",
  "job_observations",
  "changes",
  "board_sources",
  "board_runs",
  "ingestion_runs",
  "refresh_runs",
  "canonical_source_snapshots",
  "canonical_snapshot_members",
] as const;

/** Serialized full dump of every table a cycle may touch (ordered by rowid). */
export async function dumpRunState(driver: D1Driver): Promise<RunStateDump> {
  const dump: RunStateDump = {};
  for (const table of DUMPED_TABLES) {
    dump[table] = JSON.stringify(await driver.query(`SELECT * FROM ${table} ORDER BY rowid`));
  }
  return dump;
}

export async function countRows(
  driver: D1Driver,
  table: string,
  where = "1=1",
  params: readonly unknown[] = [],
): Promise<number> {
  const [row] = await driver.query<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`,
    params,
  );
  return Number(row?.count ?? 0);
}

export async function rows<T = Record<string, unknown>>(
  driver: D1Driver,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  return driver.query<T>(sql, params);
}

/** A deterministic clock: every call in one cycle returns the same instant. */
export function clockAt(iso: string): () => string {
  return () => iso;
}
