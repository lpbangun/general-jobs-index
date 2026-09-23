// Test-only helper (not a ported file): a seeded offline read-API fixture.
//
// One miniflare D1 per test file holds the same state the documented M1 seed
// produces: the fixture lifecycle cycle (open + confirmed-closed rows, tied
// change timestamps) followed by the search corpus (the FTS fixture corpus with
// the non-tech archetypes). Requests go through the real Worker handler, so the
// tests exercise the same router, allowlist, SQL and ETag logic the dev server
// serves.
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { MiniflareD1Driver, type D1BindingLike } from "../../src/db/d1-driver";
import { applySchema } from "../../src/db/schema-loader";
import { FIXTURE_LIFECYCLE_MANIFEST_PATH, runIngestCycle } from "../../src/ingest/run";
import { seedSearchCorpus } from "../../src/ingest/search-corpus";
import worker from "../../src/serve/worker";

const SIMULATED_SCRIPT = "export default { fetch() { return new Response('ok') } }";

/** Lifecycle cycle timestamp used by the fixture seed (deterministic). */
export const FIXTURE_LIFECYCLE_TIME = "2026-09-20T10:00:00.000Z";
/** Corpus seed timestamp — newer than the lifecycle, as the seed command does. */
export const FIXTURE_CORPUS_TIME = "2026-09-20T11:00:00.000Z";
export const FIXTURE_RUN_KEY = "seed:2026-09-20:1";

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
  if (options.lifecycle !== false) {
    await runIngestCycle({
      driver,
      runKey: FIXTURE_RUN_KEY,
      manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
      fixtures: true,
      clock: () => FIXTURE_LIFECYCLE_TIME,
      logger: () => undefined,
    });
  }
  if (options.corpus !== false) {
    await seedSearchCorpus(driver, { now: FIXTURE_CORPUS_TIME });
  }

  const env = { DB: binding } as unknown as Cloudflare.Env;
  return {
    driver,
    env,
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
    dispose: () => miniflare.dispose(),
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
