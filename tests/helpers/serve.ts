// Test-only helper (not a ported file): a seeded offline read-API fixture.
//
// One miniflare D1 per test file holds the same state the documented M1 seed
// produces: the fixture lifecycle cycle (open + confirmed-closed rows, tied
// change timestamps) followed by the search corpus (the FTS fixture corpus with
// the non-tech archetypes). Requests go through the real Worker handler, so the
// tests exercise the same router, allowlist, SQL and ETag logic the dev server
// serves.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { MiniflareD1Driver, type D1BindingLike } from "../../src/db/d1-driver";
import { applySchema } from "../../src/db/schema-loader";
import { FIXTURE_LIFECYCLE_MANIFEST_PATH, runIngestCycle } from "../../src/ingest/run";
import { seedSearchCorpus } from "../../src/ingest/search-corpus";
import worker from "../../src/serve/worker";
import { persistReviewedSourceReceipts } from "../../src/discovery/operations";

const SIMULATED_SCRIPT = "export default { fetch() { return new Response('ok') } }";

/** Lifecycle cycle timestamp used by the fixture seed (deterministic). */
export const FIXTURE_LIFECYCLE_TIME = "2026-09-20T10:00:00.000Z";
/** Corpus seed timestamp — newer than the lifecycle, as the seed command does. */
export const FIXTURE_CORPUS_TIME = "2026-09-20T11:00:00.000Z";
export const FIXTURE_RUN_KEY = "seed:2026-09-20:1";
/**
 * Second cycle (the read surfaces' `test-run-2` scenarios: the recovery
 * checkpoint, the new-identity window). Newer than both seeds above.
 */
export const FIXTURE_SECOND_CYCLE_TIME = "2026-09-20T12:00:00.000Z";
export const FIXTURE_SECOND_RUN_KEY = "test-run-2";
/**
 * Build identity the fixture serves as `deployed_sha`.
 *
 * The Worker reads `__DEPLOYED_SHA__`, which the bundler define supplies on a
 * real deploy; a test bundle has none, so the fixture installs one (and the
 * coverage suite also pins the honest `null` when it is absent).
 */
export const FIXTURE_DEPLOYED_SHA = "0123456789abcdef0123456789abcdef01234567";

export type ServeCall = {
  status: number;
  headers: Headers;
  body: string;
  json: <T = Record<string, unknown>>() => T;
};

export type ServeFixture = {
  driver: MiniflareD1Driver;
  env: Cloudflare.Env;
  call(path: string, init?: RequestInit): Promise<ServeCall>;
  /** Run one more fixture cycle (a later run key / clock) against the same DB. */
  runCycle(options?: { runKey?: string; at?: string }): Promise<void>;
  dispose(): Promise<void>;
};

export type ServeFixtureOptions = {
  /** Run the fixture lifecycle cycle first (default true). */
  lifecycle?: boolean;
  /** Seed the search corpus (default true). */
  corpus?: boolean;
};

/** Boot a miniflare D1, apply the schema, seed the read-surface state. */
export async function createServeFixture(options: ServeFixtureOptions = {}): Promise<ServeFixture> {
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: SIMULATED_SCRIPT,
      d1Databases: { DB: "general-jobs-index" },
    }),
  );
  const binding = (await miniflare.getD1Database("DB")) as unknown as D1BindingLike;
  const driver = MiniflareD1Driver.fromBinding(binding);
  await applySchema(driver);
  const sourceReceipts = JSON.parse(readFileSync(
    fileURLToPath(new URL("../../manifest/sources.json", import.meta.url)),
    "utf8",
  )) as Record<string, unknown>[];
  await persistReviewedSourceReceipts(driver, sourceReceipts, "2026-09-20T09:00:00.000Z");
  // Stand in for the bundler define (`wrangler.toml [define]`): the coverage
  // surface reports the build identity the bundle carries, and a test bundle
  // would otherwise carry none. The fixture clock keeps freshness checks
  // deterministic against the fixed offline cycle receipts.
  const fixtureGlobals = globalThis as unknown as Record<string, unknown>;
  const previousFixtureNow = fixtureGlobals.__GJI_FIXTURE_NOW__;
  fixtureGlobals.__DEPLOYED_SHA__ = FIXTURE_DEPLOYED_SHA;
  fixtureGlobals.__GJI_FIXTURE_NOW__ = FIXTURE_CORPUS_TIME;
  const runCycle = async (cycle: { runKey?: string; at?: string } = {}) => {
    await runIngestCycle({
      driver,
      runKey: cycle.runKey ?? FIXTURE_RUN_KEY,
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: () => cycle.at ?? FIXTURE_LIFECYCLE_TIME,
      logger: () => undefined,
    });
  };
  if (options.lifecycle !== false) await runCycle();
  if (options.corpus !== false) {
    await seedSearchCorpus(driver, { now: FIXTURE_CORPUS_TIME });
  }

  const env = { DB: binding } as unknown as Cloudflare.Env;
  return {
    driver,
    env,
    runCycle,
    async call(path: string, init?: RequestInit): Promise<ServeCall> {
      const request = new Request(`http://read-api.test${path}`, init);
      const response = await worker.fetch(request, env);
      const body = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body,
        json: <T = Record<string, unknown>>() => JSON.parse(body) as T,
      };
    },
    async dispose() {
      if (previousFixtureNow === undefined) delete fixtureGlobals.__GJI_FIXTURE_NOW__;
      else fixtureGlobals.__GJI_FIXTURE_NOW__ = previousFixtureNow;
      await miniflare.dispose();
    },
  };
}

/** Page of a search response (`data` rows + `page` info). */
export type SearchPage = {
  data: Array<Record<string, unknown>>;
  page: { next_cursor: string | null; total: number; generated_at: string };
  schema_version: string;
};

/** ids of a search response in order. */
export function idsOf(page: SearchPage): string[] {
  return page.data.map((row) => String(row.id));
}

/** The corpus row used by detail-parity cases. */
export async function firstRowId(fixture: ServeFixture, path: string): Promise<string> {
  const response = await fixture.call(path);
  const body = response.json<SearchPage>();
  const id = body.data[0]?.id;
  if (!id) throw new Error(`no rows for ${path}`);
  return String(id);
}
