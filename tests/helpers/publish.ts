// Test-only helper (not a ported file): a publish fixture over a seeded offline
// D1, with a scratch publish root so tests never touch the repository's own
// `snapshot/` or `exports/` directories.
//
// The fixture reuses the read-API fixture (lifecycle cycle + corpus + the REAL
// Worker handler), so an export can be compared against the very surfaces it must
// agree with (VAL-PUB-006/021, VAL-CROSS-005).
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MiniflareD1Driver } from "../../src/db/d1-driver";
import { publishPaths, REPO_ROOT, type PublishPaths } from "../../src/publish/paths";
import { loadScopeSource, type RedistributionScope } from "../../src/publish/scope";
import { publishSnapshot, type PublishOptions, type PublishResult } from "../../src/publish/snapshot";
import { createServeFixture, type ServeFixture, type ServeFixtureOptions } from "./serve";

/** The checked-in M1 fixture scope source (the CLI's registry fallback). */
export const FIXTURE_SCOPE_PATH = join(REPO_ROOT, "fixtures", "publish-scopes.json");

export type PublishFixture = {
  serve: ServeFixture;
  driver: MiniflareD1Driver;
  env: Cloudflare.Env;
  /** Scratch publish root (a temp directory, removed on dispose). */
  root: string;
  paths: PublishPaths;
  scopes: Map<string, RedistributionScope>;
  call: ServeFixture["call"];
  runCycle: ServeFixture["runCycle"];
  publish(options?: Partial<PublishOptions>): Promise<PublishResult>;
  /** Run a publish that is expected to fail; the error is returned, not thrown. */
  attempt(options?: Partial<PublishOptions>): Promise<{ ok: true; result: PublishResult } | { ok: false; error: unknown }>;
  readText(path: string): Promise<string>;
  sha256(path: string): Promise<string>;
  listSnapshotDir(): Promise<string[]>;
  listExportsDir(): Promise<string[]>;
  dispose(): Promise<void>;
};

/** Sorted directory listing (missing directories read as empty). */
export async function listDir(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort();
  } catch {
    return [];
  }
}

export async function fileSha256(path: string): Promise<string> {
  const bytes = await readFile(path);
  return createHash("sha256").update(bytes).digest("hex");
}

export type PublishFixtureOptions = ServeFixtureOptions & {
  /** Reuse an existing scratch root instead of creating one. */
  root?: string;
};

export async function createPublishFixture(
  options: PublishFixtureOptions = {},
): Promise<PublishFixture> {
  const serve = await createServeFixture(options);
  const root = options.root ?? (await mkdtemp(join(tmpdir(), "gji-publish-")));
  const paths = publishPaths(root);
  const scopeSource = {
    path: FIXTURE_SCOPE_PATH,
    origin: "fixture-scopes" as const,
    scopes: loadScopeSource(FIXTURE_SCOPE_PATH),
  };
  const publish = (overrides: Partial<PublishOptions> = {}) =>
    publishSnapshot({
      driver: serve.driver,
      paths,
      scopes: scopeSource.scopes,
      scopeSource,
      ...overrides,
    });
  return {
    serve,
    driver: serve.driver,
    env: serve.env,
    root,
    paths,
    scopes: scopeSource.scopes,
    call: serve.call,
    runCycle: serve.runCycle,
    publish,
    async attempt(overrides: Partial<PublishOptions> = {}) {
      try {
        return { ok: true, result: await publish(overrides) };
      } catch (error) {
        return { ok: false, error };
      }
    },
    readText: (path: string) => readFile(path, "utf8"),
    sha256: fileSha256,
    listSnapshotDir: () => listDir(paths.snapshotDir),
    listExportsDir: () => listDir(paths.exportsDir),
    async dispose() {
      await serve.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}
