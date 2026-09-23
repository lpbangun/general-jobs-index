// Publish unit surface (VAL-PUB-008/009/011/016/017 at the module level, plus the
// path, scope, CLI and consistency contracts the CLI path depends on).
//
// No D1 boot here: the driver seam is a small in-memory fake that answers exactly
// the statements the publisher issues, so the verification, path and scope rules
// are pinned fast. The end-to-end cases (real D1 + the real Worker handler) live
// in tests/export-generation.test.ts and tests/export-fingerprint.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { D1Driver, D1Statement } from "../src/db/d1-driver";
import {
  checkExportConsistency,
  exportFingerprint,
  exportJobLine,
  renderJobsJsonl,
  LICENSE_SCOPE,
} from "../src/publish/exports";
import { publishPaths, livePaths, stagingPaths } from "../src/publish/paths";
import {
  ATTRIBUTION_SCOPE,
  WITHHELD_SCOPE,
  parseScopeSource,
  resolveScopeSource,
  scopeForBoard,
  ScopeSourceError,
} from "../src/publish/scope";
import {
  buildSnapshot,
  claimPublishRunId,
  parsePublishArgs,
  publishReceiptLine,
  publishSnapshot,
  DEFAULT_LOCAL_PERSIST_ROOT,
} from "../src/publish/snapshot";
import { listDir } from "./helpers/publish";

type FakeJob = Record<string, unknown>;

function fakeJobRow(overrides: FakeJob = {}): FakeJob {
  return {
    id: "job_fixture_0001",
    title: "Registered Nurse",
    summary: "Fixture summary",
    description: "Fixture description body",
    location: "Remote - US",
    remote_status: "Remote",
    employment_type: "Full-time",
    role_family: "clinical",
    sector: "Healthcare",
    status: "open",
    closed_at: null,
    compensation: "See posting",
    canonical_url: "https://jobs.example.test/board/1",
    apply_url: "https://jobs.example.test/board/1",
    provider: "greenhouse",
    board_id: "acme-health",
    evidence_url: "https://jobs.example.test/board/1",
    parser_version: "fixture-1.0",
    snapshot_run_id: "fixture-run-1",
    geography_status: "remote_us",
    published_at: null,
    first_seen_at: "2026-09-20T10:00:00.000Z",
    last_seen_at: "2026-09-20T10:00:00.000Z",
    last_verified_at: "2026-09-20T10:00:00.000Z",
    ...overrides,
  };
}

type FakeDriver = D1Driver & { receipts: Array<{ run_key: unknown; metrics: unknown }> };

/** A driver answering exactly the statements the publisher issues. */
function fakeDriver(jobs: FakeJob[]): FakeDriver {
  const receipts: Array<{ run_key: unknown; metrics: unknown }> = [];
  return {
    receipts,
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (/MIN\(occurred_at\)/.test(sql)) return [{ value: null }] as T[];
      if (/FROM jobs/.test(sql)) return jobs as T[];
      if (/FROM changes/.test(sql)) return [] as T[];
      if (/FROM ingestion_runs/.test(sql)) {
        return receipts.filter((receipt) => receipt.run_key === params[0]) as T[];
      }
      throw new Error(`fake driver: unexpected query ${sql}`);
    },
    async run(sql: string, params: readonly unknown[] = []) {
      if (/INSERT INTO ingestion_runs/.test(sql)) {
        receipts.push({ run_key: params[0], metrics: params[3] });
      }
      return { changes: 1 };
    },
    async batch(statements: readonly D1Statement[]) {
      return statements.map(() => ({ changes: 0 }));
    },
  };
}

async function withTempRoot<T>(work: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "gji-publish-unit-"));
  try {
    return await work(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("publish paths keep staging beside the live snapshot and out of exports/", () => {
  const paths = publishPaths("/tmp/publish-root");
  assert.equal(paths.liveSnapshot, join("/tmp/publish-root", "snapshot", "jobs.json"));
  assert.equal(paths.nextSnapshot, join("/tmp/publish-root", "snapshot", "jobs.next.json"));
  assert.equal(paths.jobsExport, join("/tmp/publish-root", "exports", "jobs.jsonl"));
  assert.equal(paths.changesExport, join("/tmp/publish-root", "exports", "changes.json"));
  assert.notEqual(paths.nextSnapshot, paths.liveSnapshot);
  for (const staging of stagingPaths(paths)) {
    assert.ok(!staging.startsWith(`${paths.exportsDir}/`), `${staging} must not live inside exports/`);
    assert.ok(!livePaths(paths).includes(staging), `${staging} must not be a live path`);
  }
  // The staging directory is a sibling of exports/, never exports/ itself.
  assert.equal(paths.snapshotDir, join("/tmp/publish-root", "snapshot"));
});

test("scope source: both document shapes parse, unknown values throw, defaults withhold", () => {
  const registry = parseScopeSource(
    [
      { board_id: "acme-health", redistribution: "attribution" },
      { board_id: "acme-quiet", redistribution: "metadata_only" },
      { board_id: "acme-silent" },
    ],
    "registry",
  );
  assert.equal(registry.get("acme-health"), ATTRIBUTION_SCOPE);
  assert.equal(registry.get("acme-quiet"), WITHHELD_SCOPE);
  assert.equal(registry.get("acme-silent"), WITHHELD_SCOPE, "a silent entry must be withheld");
  assert.equal(scopeForBoard(registry, "acme-unknown"), WITHHELD_SCOPE);
  assert.equal(scopeForBoard(undefined, "acme-health"), WITHHELD_SCOPE);

  const fixture = parseScopeSource({ boards: [{ board_id: "corpus-health", redistribution: "attribution" }] }, "fixture");
  assert.equal(fixture.get("corpus-health"), ATTRIBUTION_SCOPE);

  assert.throws(
    () => parseScopeSource([{ board_id: "acme", redistribution: "public_domain" }], "registry"),
    (error: unknown) =>
      error instanceof ScopeSourceError && /unknown redistribution "public_domain"/.test(error.message),
  );
  assert.throws(() => parseScopeSource({ note: "no boards" }, "fixture"), ScopeSourceError);
});

test("scope resolution prefers the registry and falls back to the fixture file", async () => {
  await withTempRoot(async (root) => {
    const registry = join(root, "manifest", "boards.json");
    const fixture = join(root, "fixtures", "publish-scopes.json");
    await mkdir(join(root, "manifest"), { recursive: true });
    await mkdir(join(root, "fixtures"), { recursive: true });
    await writeFile(
      registry,
      JSON.stringify([{ board_id: "acme-health", redistribution: "metadata_only" }]),
    );
    await writeFile(
      fixture,
      JSON.stringify({ boards: [{ board_id: "acme-health", redistribution: "attribution" }] }),
    );

    const preferred = resolveScopeSource({ root });
    assert.equal(preferred?.origin, "registry");
    assert.equal(preferred?.scopes.get("acme-health"), WITHHELD_SCOPE);

    await rm(registry);
    const fallback = resolveScopeSource({ root });
    assert.equal(fallback?.origin, "fixture-scopes");
    assert.equal(fallback?.scopes.get("acme-health"), ATTRIBUTION_SCOPE);

    await rm(fixture);
    assert.equal(resolveScopeSource({ root }), null);
  });
});

test("publish CLI flags parse, default to the offline local target, and reject unknown flags", () => {
  const defaults = parsePublishArgs([]);
  assert.equal(defaults.mode, "local");
  assert.equal(defaults.database, "general-jobs-index");
  assert.equal(defaults.persistTo, null);
  assert.equal(defaults.applySchema, null);
  assert.equal(defaults.check, false);
  assert.equal(DEFAULT_LOCAL_PERSIST_ROOT, ".wrangler/state/v3");

  const remote = parsePublishArgs([
    "--remote",
    "--database",
    "general-jobs-index",
    "--manifest",
    "/tmp/scopes.json",
    "--root",
    "/tmp/publish-root",
    "--apply-schema",
    "--persist-to",
    "/tmp/state",
  ]);
  assert.equal(remote.mode, "remote");
  assert.equal(remote.scopePath, "/tmp/scopes.json");
  assert.equal(remote.root, "/tmp/publish-root");
  assert.equal(remote.applySchema, true);
  assert.equal(remote.persistTo, "/tmp/state");
  assert.equal(parsePublishArgs(["--check"]).check, true);
  assert.equal(parsePublishArgs(["--help"]).help, true);
  assert.throws(() => parsePublishArgs(["--bogus"]), /Unknown option --bogus/);
  assert.throws(() => parsePublishArgs(["--root"]), /Missing value for --root/);
});

test("jobs.jsonl is pure NDJSON: no meta line, one row per line, empty stays empty", () => {
  assert.equal(renderJobsJsonl([]), "", "an empty publish is a zero-byte, zero-line file");
  const one = renderJobsJsonl([{ id: "job_1", status: "open" }]);
  assert.equal(one, '{"id":"job_1","status":"open"}\n');
  const two = renderJobsJsonl([
    { id: "job_1", status: "open" },
    { id: "job_2", status: "closed" },
  ]);
  assert.equal(two.split("\n").filter(Boolean).length, 2);
  assert.ok(two.endsWith("\n"));
});

test("count mismatch aborts before any write and names the counts", async () => {
  await withTempRoot(async (root) => {
    const driver = fakeDriver([fakeJobRow(), fakeJobRow({ id: "job_fixture_0002", canonical_url: "https://jobs.example.test/board/2" })]);
    const paths = publishPaths(root);
    await assert.rejects(
      () =>
        publishSnapshot({
          driver,
          paths,
          scopes: new Map([["acme-health", ATTRIBUTION_SCOPE]]),
          generatedAt: "2026-09-23T12:00:00.000Z",
          builder: async (source) => {
            const document = await buildSnapshot(source);
            document.jobs.pop(); // a truncated build: same fingerprint claim, one row missing
            return document;
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        /count mismatch/i.test(error.message) &&
        /jobs:1/.test(error.message) &&
        /jobs:2/.test(error.message),
    );
    assert.deepEqual(await listDir(paths.snapshotDir), [], "a failed verify wrote staging");
    assert.deepEqual(await listDir(paths.exportsDir), [], "a failed verify wrote exports");
  });
});

test("fingerprint mismatch aborts with both fingerprints and leaves live state untouched", async () => {
  await withTempRoot(async (root) => {
    const driver = fakeDriver([fakeJobRow()]);
    const paths = publishPaths(root);
    await assert.rejects(
      () =>
        publishSnapshot({
          driver,
          paths,
          scopes: new Map([["acme-health", ATTRIBUTION_SCOPE]]),
          generatedAt: "2026-09-23T12:00:00.000Z",
          builder: async (source) => {
            const document = await buildSnapshot(source);
            const tampered = { ...document.jobs[0], title: "Tampered title" };
            document.jobs[0] = tampered;
            document.meta.snapshot_fingerprint = exportFingerprint(document.jobs.map(exportJobLine));
            return document;
          },
        }),
      (error: unknown) => {
        if (!(error instanceof Error) || !/fingerprint mismatch/i.test(error.message)) return false;
        const fingerprints = error.message.match(/fnv1a32:[0-9a-f]{8}:\d+/g) ?? [];
        return fingerprints.length === 2 && fingerprints[0] !== fingerprints[1];
      },
    );
    assert.deepEqual(await listDir(paths.snapshotDir), []);
    assert.deepEqual(await listDir(paths.exportsDir), []);
  });
});

test("publish run ids are unique per timestamp and recorded in the receipt table", async () => {
  const driver = fakeDriver([]);
  const first = await claimPublishRunId(driver, "2026-09-23T12:00:00.000Z");
  assert.equal(first, "publish:2026-09-23T12:00:00.000Z");
  await driver.run("INSERT INTO ingestion_runs (run_key) VALUES (?)", [first]);
  const second = await claimPublishRunId(driver, "2026-09-23T12:00:00.000Z");
  assert.equal(second, "publish:2026-09-23T12:00:00.000Z:2");
  assert.notEqual(first, second);
});

test("the receipt line carries counts, fingerprint and run id", async () => {
  await withTempRoot(async (root) => {
    const driver = fakeDriver([fakeJobRow()]);
    const paths = publishPaths(root);
    const result = await publishSnapshot({
      driver,
      paths,
      scopes: new Map([["acme-health", ATTRIBUTION_SCOPE]]),
      generatedAt: "2026-09-23T12:00:00.000Z",
      runId: "publish:2026-09-23T12:00:00.000Z",
    });
    const line = publishReceiptLine(result, root);
    assert.match(line, /^publish: verified counts=jobs:1,open:1,closed:0,changes:0 /);
    assert.ok(line.includes(`fingerprint=${result.fingerprint}`));
    assert.ok(line.includes("run=publish:2026-09-23T12:00:00.000Z"));
    assert.equal(driver.receipts.length, 1);
    const metrics = JSON.parse(String(driver.receipts[0].metrics)) as Record<string, unknown>;
    assert.equal(metrics.kind, "publish");
    assert.equal(metrics.run_key, "publish:2026-09-23T12:00:00.000Z");
    assert.equal((metrics.snapshot_fingerprint as string), result.fingerprint);
  });
});

test("export consistency reports healthy and stale pairs honestly", async () => {
  await withTempRoot(async (root) => {
    const paths = publishPaths(root);
    await mkdir(paths.exportsDir, { recursive: true });
    await mkdir(paths.snapshotDir, { recursive: true });
    const empty = await checkExportConsistency(paths);
    assert.equal(empty.consistent, false);
    assert.ok(empty.problems.some((problem) => /live snapshot missing/.test(problem)));
    assert.ok(empty.problems.some((problem) => /changes export missing/.test(problem)));

    const meta = {
      generated_at: "2026-09-23T12:00:00.000Z",
      snapshot_run_id: "publish:2026-09-23T12:00:00.000Z",
      snapshot_fingerprint: "fnv1a32:deadbeef:1",
      counts: { jobs: 1, open: 1, closed: 0, changes: 0 },
      license: { name: "CC BY 4.0", scope: LICENSE_SCOPE, notice: "notice" },
    };
    await writeFile(paths.liveSnapshot, JSON.stringify({ meta, jobs: [], changes: [] }));
    await writeFile(paths.jobsExport, '{"id":"job_1"}\n');
    await writeFile(paths.changesExport, JSON.stringify({ meta, changes: [] }));
    const healthy = await checkExportConsistency(paths);
    assert.equal(healthy.consistent, true, healthy.problems.join("; "));

    const staleMeta = { ...meta, snapshot_fingerprint: "fnv1a32:feedface:1" };
    await writeFile(paths.changesExport, JSON.stringify({ meta: staleMeta, changes: [] }));
    const stale = await checkExportConsistency(paths);
    assert.equal(stale.consistent, false);
    assert.ok(stale.problems.some((problem) => /fingerprint/.test(problem)));
  });
});

test("the DATA-LICENSE scope line is verbatim in the export metadata constants", async () => {
  assert.equal(
    LICENSE_SCOPE,
    "CC BY 4.0 applies only to project-owned material; source rights remain with their owners.",
  );
  const dataLicense = await readFile(new URL("../DATA-LICENSE", import.meta.url), "utf8");
  assert.ok(dataLicense.includes(LICENSE_SCOPE), "DATA-LICENSE must carry the scope line verbatim");
});
