// Export generation, end to end over the seeded offline read state (VAL-PUB-001…
// VAL-PUB-026 minus the fingerprint-specific cases, which live in
// tests/export-fingerprint.test.ts).
//
// Every case runs against a real miniflare D1 through the real publisher and the
// real Worker handler, with the global fetch replaced by the thrower (VAL-PUB-026)
// and the publish root pointed at a scratch directory — a test never writes the
// repository's own `snapshot/` or `exports/`.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runIngestCycle } from "../src/ingest/run";
import { seedSearchCorpus } from "../src/ingest/search-corpus";
import { grantDiscoveryAdmissionPolicy, DISCOVERY_ADMISSION_POLICY_VERSION, type DiscoveryAdmissionPolicy } from "../src/discovery/admission";
import { canonicalJson, sha256 } from "../src/discovery/operations";
import { canonicalEndpoint } from "../src/lib/ats-adapters";
import { readChangeFeed } from "../src/lib/change-feed";
import { checkExportConsistency, LICENSE_NOTICE, LICENSE_SCOPE } from "../src/publish/exports";
import { publishPaths } from "../src/publish/paths";
import { ATTRIBUTION_SCOPE, parseScopeSource } from "../src/publish/scope";
import {
  buildSnapshot,
  countBuiltRows,
  publishSnapshot,
  PublishInterrupted,
} from "../src/publish/snapshot";
import { installFetchThrower, type FetchJail } from "./helpers/fetch-jail";
import {
  createPublishFixture,
  FIXTURE_SCOPE_PATH,
  type PublishFixture,
} from "./helpers/publish";
import {
  createServeFixture,
  FIXTURE_SECOND_CYCLE_TIME,
  FIXTURE_SECOND_RUN_KEY,
} from "./helpers/serve";
import { createStubFetcher, fixtureJsonResponse, manifestFixture } from "./helpers/ingest";

type Row = Record<string, unknown>;
type ChangesFile = { meta: Row & { counts: Row; license: Row }; changes: Row[] };
type AttemptResult = { ok: true; result: unknown } | { ok: false; error: unknown };

let fixture: PublishFixture;
let jail: FetchJail;

before(async () => {
  fixture = await createPublishFixture();
  jail = installFetchThrower();
});

after(async () => {
  jail.restore();
  await fixture.dispose();
});

function parseJsonl(text: string): Row[] {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Row);
}

async function exportRows(): Promise<Row[]> {
  return parseJsonl(await fixture.readText(fixture.paths.jobsExport));
}

async function changesFile(): Promise<ChangesFile> {
  return JSON.parse(await fixture.readText(fixture.paths.changesExport)) as ChangesFile;
}

async function liveSnapshot(): Promise<{ meta: Row; jobs: Row[]; changes: Row[] }> {
  return JSON.parse(await fixture.readText(fixture.paths.liveSnapshot)) as {
    meta: Row;
    jobs: Row[];
    changes: Row[];
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

/** The error of a publish attempt that must fail. */
function failureOf(attempt: AttemptResult): Error {
  assert.equal(attempt.ok, false, "expected the publish attempt to fail");
  const error = (attempt as { ok: false; error: unknown }).error;
  assert.ok(error instanceof Error, `expected an Error, saw ${String(error)}`);
  return error as Error;
}

/** Walk a paginated route to exhaustion, following `page.next_cursor`. */
async function walk(path: string): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const target: string = cursor ? `${path}${separator}cursor=${encodeURIComponent(cursor)}` : path;
    const response = await fixture.call(target);
    assert.equal(response.status, 200, `walk failed at ${target}: ${response.body.slice(0, 200)}`);
    const body = response.json<{ data: Row[]; page: { next_cursor: string | null } }>();
    rows.push(...body.data);
    cursor = body.page.next_cursor;
    if (!cursor) return rows;
  }
  throw new Error(`walk did not terminate: ${path}`);
}

const IDENTITY_FIELDS = [
  "id",
  "status",
  "closed_at",
  "provider",
  "board_id",
  "canonical_url",
  "evidence_url",
  "parser_version",
  "snapshot_run_id",
  "last_verified_at",
  "geography_status",
] as const;

function identityOf(row: Row): Row {
  const picked: Row = {};
  for (const field of IDENTITY_FIELDS) picked[field] = row[field] ?? null;
  return picked;
}

let publishedRunId = "";

test("VAL-PUB-001 happy publish: build -> verify -> atomic rename -> exports regenerated", async () => {
  const result = await fixture.publish();
  publishedRunId = result.runId;
  assert.ok(result.counts.jobs > 0);
  assert.equal(result.jobsLines, result.counts.jobs);
  assert.equal(result.changeEntries, result.counts.changes);
  assert.match(result.fingerprint, /^fnv1a32:[0-9a-f]{8}:\d+$/);

  const snapshot = await liveSnapshot();
  assert.equal(snapshot.meta.snapshot_fingerprint, result.fingerprint);
  assert.equal(snapshot.jobs.length, result.counts.jobs);
  assert.equal(snapshot.meta.snapshot_run_id, result.runId);

  assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);
  assert.deepEqual(
    await fixture.listSnapshotDir(),
    ["jobs.json"],
    "a successful publish leaves no staging residue",
  );
  assert.ok((await fixture.readText(fixture.paths.jobsExport)).length > 0);
  assert.ok((await fixture.readText(fixture.paths.changesExport)).length > 0);
  assert.equal(await exists(fixture.paths.nextSnapshot), false);
});

test("VAL-PUB-002 export counts == DB counts at snapshot time", async () => {
  const [jobs] = await fixture.driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs");
  const [closed] = await fixture.driver.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM jobs WHERE status='closed'",
  );
  const [changes] = await fixture.driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM changes");
  const rows = await exportRows();
  const file = await changesFile();

  assert.equal(rows.length, Number(jobs.n));
  assert.equal(file.changes.length, Number(changes.n));
  assert.deepEqual(file.meta.counts, {
    jobs: Number(jobs.n),
    open: Number(jobs.n) - Number(closed.n),
    closed: Number(closed.n),
    changes: Number(changes.n),
  });
});

test("VAL-PUB-003 every export row carries the provenance sextet + freshness", async () => {
  const rows = await exportRows();
  assert.ok(rows.length > 0);
  for (const row of rows) {
    for (const field of [
      "provider",
      "board_id",
      "canonical_url",
      "evidence_url",
      "parser_version",
      "snapshot_run_id",
      "last_verified_at",
    ]) {
      const value = row[field];
      assert.equal(typeof value, "string", `${row.id} has a non-string ${field}`);
      assert.ok((value as string).length > 0, `${row.id} has an empty ${field}`);
    }
  }
});

test("VAL-PUB-004 snapshot_run_id ties back to the producing run receipt", async () => {
  const file = await changesFile();
  const metaRunId = String(file.meta.snapshot_run_id);
  assert.equal(metaRunId, publishedRunId);
  const [receipt] = await fixture.driver.query<{ status: string; metrics_json: string }>(
    "SELECT status, metrics_json FROM ingestion_runs WHERE run_key=?",
    [metaRunId],
  );
  assert.ok(receipt, `no receipt row for ${metaRunId}`);
  assert.equal(receipt.status, "published");
  const metrics = JSON.parse(receipt.metrics_json) as Row;
  assert.equal(metrics.kind, "publish");
  assert.equal(metrics.snapshot_fingerprint, file.meta.snapshot_fingerprint);

  // Every row's own run id resolves to a receipt (ingest cycles + the corpus seed).
  const rows = await exportRows();
  const runIds = [...new Set(rows.map((row) => String(row.snapshot_run_id)))];
  assert.ok(runIds.length >= 1);
  for (const runId of runIds) {
    const [row] = await fixture.driver.query<{ run_key: string }>(
      "SELECT run_key FROM ingestion_runs WHERE run_key=?",
      [runId],
    );
    assert.ok(row, `export row run id ${runId} has no receipt`);
  }

  // Two distinct publishes never reuse a run id.
  const second = await fixture.publish();
  assert.notEqual(second.runId, publishedRunId);
  const [secondReceipt] = await fixture.driver.query<{ run_key: string }>(
    "SELECT run_key FROM ingestion_runs WHERE run_key=?",
    [second.runId],
  );
  assert.ok(secondReceipt);
});

test("VAL-PUB-005 confirmed-closed rows are retained with status=closed + closed_at", async () => {
  const rows = await exportRows();
  const closed = rows.filter((row) => row.status === "closed");
  assert.ok(closed.length >= 1, "the fixture lifecycle must have confirmed a close");
  for (const row of closed) assert.notEqual(row.closed_at, null, `${row.id} is closed without closed_at`);
  for (const row of rows.filter((candidate) => candidate.status !== "closed")) {
    assert.equal(row.closed_at, null, `${row.id} is open with a closed_at`);
  }
  const [dbClosed] = await fixture.driver.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM jobs WHERE status='closed'",
  );
  assert.equal(closed.length, Number(dbClosed.n));
});

test("VAL-PUB-006 stable ids are exactly the ids the read API serves", async () => {
  const rows = await exportRows();
  const exportIds = rows.map((row) => String(row.id)).sort();
  const searchIds = (await walk("/api/v1/search?status=all&limit=100"))
    .map((row) => String(row.id))
    .sort();
  assert.deepEqual(exportIds, searchIds);
  assert.equal(new Set(exportIds).size, exportIds.length, "the export repeated an id");

  // Every exported id resolves through the detail surface (never 404).
  const statuses = new Set<number>();
  for (const id of exportIds) {
    const response = await fixture.call(`/api/v1/jobs/${encodeURIComponent(id)}`);
    statuses.add(response.status);
  }
  assert.deepEqual([...statuses], [200]);

  // Ids are stable across a re-publish.
  await fixture.publish();
  const after = (await exportRows()).map((row) => String(row.id)).sort();
  assert.deepEqual(after, exportIds);
});

test("VAL-PUB-007 changes.json is (occurred_at, id) ordered and equals the API feed", async () => {
  const file = await changesFile();
  const tuples = file.changes.map((row) => [String(row.occurred_at), String(row.id)]);
  const sorted = [...tuples].sort((left, right) =>
    left[0] === right[0] ? (left[1] < right[1] ? -1 : 1) : left[0] < right[0] ? -1 : 1,
  );
  assert.deepEqual(tuples, sorted, "changes.json is not strictly (occurred_at, id) ordered");
  assert.equal(new Set(tuples.map(([at, id]) => `${at}\u0000${id}`)).size, tuples.length);

  // The API's own feed walk (exclusive cursors) yields the same entries, in order.
  const apiRows = await walk("/api/v1/changes?limit=7");
  assert.deepEqual(apiRows.map((row) => row.id), file.changes.map((row) => row.id));
  for (const [index, apiRow] of apiRows.entries()) {
    assert.deepEqual(apiRow, file.changes[index], `entry ${index} differs from the API feed`);
  }

  // A direct ported-reader replay produces the same sequence (no dup, no gap).
  const replay: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 200; page += 1) {
    const params = new URLSearchParams({ limit: "9" });
    if (cursor) params.set("cursor", cursor);
    const chunk = await readChangeFeed(fixture.driver, params);
    replay.push(...(chunk.data as Array<{ id: string }>).map((row) => row.id));
    if (!chunk.page.has_more) break;
    cursor = chunk.page.next_cursor;
  }
  assert.deepEqual(replay, file.changes.map((row) => String(row.id)));
});

test("VAL-PUB-008/010 a verification failure aborts and leaves the live state byte-identical", async () => {
  const before = {
    snapshot: await fixture.sha256(fixture.paths.liveSnapshot),
    jobs: await fixture.sha256(fixture.paths.jobsExport),
    changes: await fixture.sha256(fixture.paths.changesExport),
  };
  const search = await fixture.call("/api/v1/search?q=nurse");
  const etag = search.headers.get("etag");
  assert.ok(etag);

  const attempt = await fixture.attempt({
    builder: async (source) => {
      const document = await buildSnapshot(source);
      document.jobs.pop();
      return document;
    },
  });
  const error = failureOf(attempt);
  assert.match(error.message, /count mismatch/i);
  assert.match(error.message, /jobs:\d+/);

  assert.equal(await fixture.sha256(fixture.paths.liveSnapshot), before.snapshot);
  assert.equal(await fixture.sha256(fixture.paths.jobsExport), before.jobs);
  assert.equal(await fixture.sha256(fixture.paths.changesExport), before.changes);
  const after = await fixture.call("/api/v1/search?q=nurse");
  assert.equal(after.headers.get("etag"), etag, "the read API changed after a failed publish");
  assert.equal(after.body, search.body);
});

test("VAL-PUB-011 staging separation: a blocked build is never visible to readers", async () => {
  const paths = publishPaths(fixture.root);
  assert.notEqual(paths.nextSnapshot, paths.liveSnapshot);
  assert.ok(!paths.nextSnapshot.startsWith(paths.exportsDir));

  const before = await fixture.readText(fixture.paths.liveSnapshot);
  let release: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const inFlight = fixture.publish({
    builder: async (source) => {
      await blocked;
      return buildSnapshot(source);
    },
  });
  // While the build is blocked, readers still see only the previous complete state.
  assert.equal(await fixture.readText(fixture.paths.liveSnapshot), before);
  assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);
  release();
  await inFlight;
  assert.deepEqual(await fixture.listSnapshotDir(), ["jobs.json"]);
  assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);
});

test("VAL-PUB-012 crash before rename: previous snapshot intact, residue inert, next publish cleans it", async () => {
  const before = {
    snapshot: await fixture.sha256(fixture.paths.liveSnapshot),
    jobs: await fixture.sha256(fixture.paths.jobsExport),
    changes: await fixture.sha256(fixture.paths.changesExport),
  };
  const apiBefore = await fixture.call("/api/v1/search?limit=3");

  const attempt = await fixture.attempt({ crashBeforeRename: true });
  assert.ok(failureOf(attempt) instanceof PublishInterrupted);

  assert.equal(await fixture.sha256(fixture.paths.liveSnapshot), before.snapshot);
  assert.equal(await fixture.sha256(fixture.paths.jobsExport), before.jobs);
  assert.equal(await fixture.sha256(fixture.paths.changesExport), before.changes);
  assert.equal((await fixture.call("/api/v1/search?limit=3")).body, apiBefore.body);
  assert.ok(await exists(fixture.paths.nextSnapshot), "the staging file is the residue");
  assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);

  await fixture.publish();
  assert.deepEqual(await fixture.listSnapshotDir(), ["jobs.json"], "residue survived a publish");
});

test("VAL-PUB-013 rename atomicity: no reader-observed gap at the live path", async () => {
  const seen = new Set<string>();
  const errors: string[] = [];
  let stop = false;
  const reader = (async () => {
    while (!stop) {
      try {
        const document = JSON.parse(await fixture.readText(fixture.paths.liveSnapshot)) as {
          meta: Row;
          jobs: Row[];
        };
        assert.ok(Array.isArray(document.jobs));
        seen.add(String(document.meta.snapshot_fingerprint));
      } catch (error) {
        errors.push(String(error));
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();

  const result = await fixture.publish({
    builder: async (source) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return buildSnapshot(source);
    },
  });
  stop = true;
  await reader;

  assert.deepEqual(errors, [], "a reader observed a missing or partial live snapshot");
  assert.ok(seen.has(result.fingerprint), "the reader never observed the new snapshot");

  // The swap is a rename, and no live path is ever written in place.
  const source = await readFile(new URL("../src/publish/snapshot.ts", import.meta.url), "utf8");
  assert.match(source, /rename\(paths\.nextSnapshot, paths\.liveSnapshot\)/);
  assert.ok(
    !/writeFile\(paths\.liveSnapshot/.test(source),
    "the live path must never be written in place",
  );
});

test("VAL-PUB-014 metadata_only omits the description key (decided)", async () => {
  const rows = await exportRows();
  const withheld = rows.filter((row) => row.board_id === "aboutYou");
  assert.ok(withheld.length > 0, "the fixture must hold rows for the withheld board");
  for (const row of withheld) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(row, "description"),
      false,
      `${row.id} carries description`,
    );
  }
  // The withholding is real: the database holds long descriptions for those rows.
  const [longest] = await fixture.driver.query<{ n: number }>(
    "SELECT MAX(LENGTH(description)) AS n FROM jobs WHERE board_id='aboutYou'",
  );
  assert.ok(Number(longest.n) > 220, "the withheld board's descriptions must be substantial");
  // And attribution boards in the same export do carry the key.
  assert.ok(rows.some((row) => Object.prototype.hasOwnProperty.call(row, "description")));
});

test("VAL-PUB-015 attribution boards keep descriptions, provenance and the meta license", async () => {
  const rows = await exportRows();
  const attributed = rows.filter((row) => row.board_id === "corpus-health");
  assert.ok(attributed.length > 0);
  for (const row of attributed) {
    assert.ok(typeof row.description === "string" && (row.description as string).length > 0);
    for (const field of ["provider", "board_id", "canonical_url", "evidence_url"]) {
      assert.ok(String(row[field]).length > 0, `${row.id} lost ${field}`);
    }
  }
  const file = await changesFile();
  assert.equal(file.meta.license.name, "CC BY 4.0");
  assert.equal(file.meta.license.scope, LICENSE_SCOPE);
  assert.equal(file.meta.license.notice, LICENSE_NOTICE);
});

test("VAL-PUB-016 the DATA-LICENSE scope line is verbatim in the export metadata and docs", async () => {
  const file = await changesFile();
  assert.equal(file.meta.license.scope, LICENSE_SCOPE);
  assert.equal(
    LICENSE_SCOPE,
    "CC BY 4.0 applies only to project-owned material; source rights remain with their owners.",
  );
  const dataLicense = await readFile(new URL("../DATA-LICENSE", import.meta.url), "utf8");
  const llms = await readFile(new URL("../llms.txt", import.meta.url), "utf8");
  assert.ok(dataLicense.includes(LICENSE_SCOPE), "DATA-LICENSE must carry the scope line verbatim");
  assert.ok(llms.includes(LICENSE_SCOPE), "llms.txt must carry the scope line verbatim");
});

test("VAL-PUB-017 no wording claims ownership of third-party descriptions", async () => {
  const claim =
    /(we|the project|this (project|dataset)) (owns|holds (the )?(copyright|rights))|all descriptions (are )?(our|owned)|original(?:ly)? (written|authored) by us/i;
  const surfaces = [
    await fixture.readText(fixture.paths.jobsExport),
    await fixture.readText(fixture.paths.changesExport),
    await readFile(new URL("../DATA-LICENSE", import.meta.url), "utf8"),
    await readFile(new URL("../llms.txt", import.meta.url), "utf8"),
  ];
  for (const surface of surfaces) {
    assert.equal(claim.test(surface), false, "an ownership claim appeared");
  }
  assert.ok(surfaces[1].includes("source rights remain with their owners"));
});

test("VAL-PUB-018 re-publish reflects latest ingest state (open + close)", async () => {
  const beforeIds = new Set((await exportRows()).map((row) => String(row.id)));
  await fixture.runCycle({ runKey: FIXTURE_SECOND_RUN_KEY, at: FIXTURE_SECOND_CYCLE_TIME });
  const result = await fixture.publish();

  const rows = await exportRows();
  const newIds = rows.map((row) => String(row.id)).filter((id) => !beforeIds.has(id));
  assert.ok(newIds.length >= 1, "the second cycle added no identity");
  for (const id of newIds) {
    const row = rows.find((candidate) => candidate.id === id) as Row;
    assert.equal(row.status, "open");
    assert.ok(String(row.evidence_url).length > 0);
  }

  const [dbJobs] = await fixture.driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs");
  const [dbClosed] = await fixture.driver.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM jobs WHERE status='closed'",
  );
  assert.equal(rows.length, Number(dbJobs.n));
  assert.equal(result.counts.jobs, Number(dbJobs.n));
  assert.equal(result.counts.closed, Number(dbClosed.n));
  const closedRows = rows.filter((row) => row.status === "closed");
  assert.equal(closedRows.length, Number(dbClosed.n));
  for (const row of closedRows) assert.notEqual(row.closed_at, null);
});

test("VAL-PUB-021 export and detail agree on identity/status fields (100%)", async () => {
  const rows = await exportRows();
  for (const row of rows) {
    const id = String(row.id);
    const detail = await fixture.call(`/api/v1/jobs/${encodeURIComponent(id)}`);
    assert.equal(detail.status, 200, `detail failed for ${id}`);
    const body = detail.json<{ data: Row }>().data;
    assert.deepEqual(identityOf(body), identityOf(row), `identity drift for ${id}`);
  }
  // The verbose representation carries the same identity fields.
  const sample = rows[0];
  const full = await fixture.call(
    `/api/v1/jobs/${encodeURIComponent(String(sample.id))}?fields=full`,
  );
  assert.deepEqual(identityOf(full.json<{ data: Row }>().data), identityOf(sample));
});

test("VAL-PUB-022 exports carry full descriptions while the compact API stays at 220 chars", async () => {
  const rows = await exportRows();
  const long = rows.filter(
    (row) => typeof row.description === "string" && (row.description as string).length > 220,
  );
  assert.ok(long.length >= 1, "at least one attribution row must keep a long description");

  const page = await fixture.call("/api/v1/search?limit=100&status=all");
  const body = page.json<{ data: Row[] }>();
  assert.ok(body.data.length > 0);
  for (const row of body.data) {
    assert.ok(String(row.summary).length <= 220, `${row.id} compact summary exceeds 220 chars`);
    assert.equal(Object.prototype.hasOwnProperty.call(row, "description"), false);
  }
});

test("VAL-PUB-023 a quarantined cycle exposes zero would-be mutations", async () => {
  await fixture.publish();
  const beforeRows = await fixture.readText(fixture.paths.jobsExport);
  const beforeChanges = (await changesFile()).changes;

  const stub = createStubFetcher([
    { match: "acme-mass", respond: () => fixtureJsonResponse("boards/mass-guard-cycle-2.json") },
  ]);
  const cycle = await runIngestCycle({
    driver: fixture.driver,
    runKey: "ingest:2026-09-20:77",
    manifestEntries: manifestFixture("manifests/mass-guard-flow.json"),
    fetcher: stub.fetcher,
    clock: () => "2026-09-20T14:00:00.000Z",
  });
  assert.equal(cycle.kind, "executed");
  const quarantine = cycle.summary?.receipts.find((receipt) => receipt.board_id === "acme-mass");
  assert.equal(quarantine?.status, "quarantined");
  assert.ok(Number(quarantine?.missing_count) >= 10, "the guard must have seen a mass disappearance");

  const result = await fixture.publish();
  assert.equal(
    await fixture.readText(fixture.paths.jobsExport),
    beforeRows,
    "exports moved after a quarantined cycle",
  );
  assert.deepEqual((await changesFile()).changes, beforeChanges);
  assert.equal(result.counts.jobs, (await exportRows()).length);
});

test("VAL-PUB-024 first/empty publish produces well-formed empty exports", async () => {
  const empty = await createServeFixture({ lifecycle: false, corpus: false });
  const root = await mkdtemp(join(tmpdir(), "gji-publish-empty-"));
  try {
    const scopes = parseScopeSource(
      JSON.parse(await readFile(FIXTURE_SCOPE_PATH, "utf8")) as unknown,
      "fixture",
    );
    const paths = publishPaths(root);
    const first = await publishSnapshot({
      driver: empty.driver,
      paths,
      scopes,
      generatedAt: "2026-09-23T12:00:00.000Z",
    });
    assert.equal(first.counts.jobs, 0);
    assert.equal(first.counts.changes, 0);
    assert.equal(await readFile(paths.jobsExport, "utf8"), "");
    const file = JSON.parse(await readFile(paths.changesExport, "utf8")) as ChangesFile;
    assert.deepEqual(file.meta.counts, { jobs: 0, open: 0, closed: 0, changes: 0 });
    assert.deepEqual(file.changes, []);

    const second = await publishSnapshot({
      driver: empty.driver,
      paths,
      scopes,
      generatedAt: "2026-09-23T12:30:00.000Z",
    });
    assert.equal(second.fingerprint, first.fingerprint, "the empty fingerprint must be deterministic");
    assert.notEqual(second.runId, first.runId);
    const consistency = await checkExportConsistency(paths);
    assert.equal(consistency.consistent, true, consistency.problems.join("; "));
  } finally {
    await empty.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("VAL-PUB-025 rename->export-regen crash detectable; re-publish heals", async () => {
  await seedSearchCorpus(fixture.driver, { now: "2026-09-20T15:00:00.000Z" });
  const attempt = await fixture.attempt({ crashAfterRename: true });
  assert.ok(failureOf(attempt) instanceof PublishInterrupted);

  const broken = await checkExportConsistency(fixture.paths);
  assert.equal(broken.consistent, false, "stale exports must never look consistent");
  assert.ok(
    broken.problems.some((problem) => /fingerprint|counts/.test(problem)),
    `unexpected problems: ${broken.problems.join("; ")}`,
  );

  const healed = await fixture.publish();
  const report = await checkExportConsistency(fixture.paths);
  assert.equal(report.consistent, true, report.problems.join("; "));
  const rows = await exportRows();
  assert.equal(rows.length, healed.counts.jobs);
  const snapshot = await liveSnapshot();
  assert.equal((await changesFile()).meta.snapshot_fingerprint, snapshot.meta.snapshot_fingerprint);
});

test("VAL-PUB-026 the whole publish path runs with the fetch-thrower armed", async () => {
  const result = await fixture.publish();
  assert.ok(result.counts.jobs > 0);
  assert.deepEqual(jail.calls, [], `outbound requests attempted: ${jail.calls.join(", ")}`);
  assert.deepEqual(await fixture.listExportsDir(), ["changes.json", "jobs.jsonl"]);
});

test("the snapshot the exports came from matches what the builder produces", async () => {
  const built = await buildSnapshot({
    driver: fixture.driver,
    scopes: fixture.scopes,
    generatedAt: "2026-09-23T12:00:00.000Z",
    runId: "publish:probe",
  });
  assert.deepEqual(countBuiltRows(built), built.meta.counts);
  const snapshot = await liveSnapshot();
  assert.equal(snapshot.jobs.length, built.jobs.length);
});

test("snapshot projections withhold policy-derived source text and retain metadata and history", async () => {
  const [closedJob] = await fixture.driver.query<{
    id: string; canonical_url: string; apply_url: string; closed_at: string | null;
  }>("SELECT id, canonical_url, apply_url, closed_at FROM jobs WHERE status='closed' AND EXISTS (SELECT 1 FROM changes WHERE entity_type='job' AND entity_id=jobs.id AND change_type='job_closed') ORDER BY id LIMIT 1");
  assert.ok(closedJob, "the lifecycle fixture has a retained confirmed-closed posting");
  const [legacyJob] = await fixture.driver.query<{
    id: string; board_id: string; summary: string | null; description: string | null;
  }>("SELECT id, board_id, summary, description FROM jobs WHERE board_id='corpus-health' AND status='open' AND summary<>'' ORDER BY id LIMIT 1");
  assert.ok(legacyJob, "the fixture has a lawful legacy attribution row for the unchanged control");
  assert.equal(fixture.scopes.get(legacyJob.board_id), ATTRIBUTION_SCOPE);

  const [publicSource] = await fixture.driver.query<{ source_id: string }>(
    "SELECT source_id FROM discovery_source_receipts WHERE access_mode='public_page' ORDER BY source_id LIMIT 1",
  );
  assert.ok(publicSource?.source_id, "the test grants its local policy over a real reviewed fixture source receipt");
  const policyApprovedAt = "2026-09-30T12:30:00.000Z";
  const policyOrigin = new URL(canonicalEndpoint("greenhouse", "snapshot-policy-projection")).origin;
  const policy = {
    version: DISCOVERY_ADMISSION_POLICY_VERSION,
    max_admissions_per_cycle: 1,
    minimum_us_eligible_jobs: 1,
    permitted_sources: [publicSource.source_id],
    permitted_providers: ["greenhouse"],
    provider_rules: {
      greenhouse: {
        api_scope: "canonical_public_job_postings",
        api_origin: policyOrigin,
        robots_url: `${policyOrigin}/robots.txt`,
        terms_url: "https://boards.greenhouse.io/terms",
        redistribution: "metadata_only",
        permitted_fields: ["apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title"],
        evidence_rule: "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot",
        max_rps: 0.5,
        honor_retry_after: true,
      },
    },
  } satisfies DiscoveryAdmissionPolicy;
  const policyHash = await grantDiscoveryAdmissionPolicy(
    fixture.driver,
    policy,
    "synthetic local publisher-test reviewer",
    policyApprovedAt,
  );
  const policyBoardId = `snapshot-policy-${closedJob.id}`;
  const sourceTextSentinel = "GJI_SNAPSHOT_POLICY_SOURCE_SENTINEL_20261002_94c78f81";
  await fixture.driver.run(
    "UPDATE jobs SET provider='greenhouse', board_id=?, summary=?, description=? WHERE id=?",
    [policyBoardId, sourceTextSentinel, sourceTextSentinel, closedJob.id],
  );
  const [closedChange] = await fixture.driver.query<{
    id: string; title: string; source_url: string; description: string;
  }>("SELECT id, title, source_url, description FROM changes WHERE entity_type='job' AND entity_id=? AND change_type='job_closed' ORDER BY occurred_at DESC, id DESC LIMIT 1", [closedJob.id]);
  assert.ok(closedChange, "the retained closed job has a canonical close-history event");
  await fixture.driver.run("UPDATE changes SET description=? WHERE id=?", [sourceTextSentinel, closedChange.id]);

  const boardReceipt = {
    employer: "Synthetic local snapshot test employer",
    domain: "snapshot-policy-fixture.example",
    sector: "Healthcare",
    sector_basis: "source_stated",
    careers_url: "https://snapshot-policy-fixture.example/careers",
    provider: "greenhouse",
    board_id: policyBoardId,
    review_status: "approved",
    permission: {
      access_mode: "public_page",
      robots_url: `${policyOrigin}/robots.txt`,
      terms_url: "https://boards.greenhouse.io/terms",
      reviewed_by: "synthetic local publisher-test reviewer",
      reviewed_at: policyApprovedAt,
      policy_sha256: policyHash,
      api_scope: "canonical_public_job_postings",
      rights_scope: "metadata_only",
      evidence_rule: "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot",
    },
    redistribution: "metadata_only",
    rate_limit: { max_rps: 0.5, honor_retry_after: true },
    discovery: {
      kind: "cleared_index",
      evidence_url: "https://snapshot-policy-fixture.example/listing",
      source_id: publicSource.source_id,
    },
    policy_derivation: { policy_version: DISCOVERY_ADMISSION_POLICY_VERSION, policy_sha256: policyHash },
  };
  const receiptJson = canonicalJson(boardReceipt);
  const receiptHash = await sha256(receiptJson);
  await fixture.driver.run(
    `INSERT INTO discovery_board_receipts
       (provider, board_id, employer, domain, careers_url, receipt_json, receipt_sha256,
        receipt_origin, policy_sha256, reviewed_by, reviewed_at, review_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'admission_policy', ?, ?, ?, 'approved')`,
    ["greenhouse", policyBoardId, boardReceipt.employer, boardReceipt.domain, boardReceipt.careers_url,
      receiptJson, receiptHash, policyHash, "synthetic local publisher-test reviewer", policyApprovedAt],
  );
  await fixture.driver.run(
    `INSERT INTO discovery_admissions
       (provider, board_id, employer_domain, cohort, source_id, receipt_json, receipt_sha256, policy_version, admitted_at)
     VALUES (?, ?, ?, 'net_new', ?, ?, ?, ?, ?)`,
    ["greenhouse", policyBoardId, boardReceipt.domain, publicSource.source_id, receiptJson, receiptHash,
      DISCOVERY_ADMISSION_POLICY_VERSION, policyApprovedAt],
  );
  const [storedReceipt] = await fixture.driver.query<{
    receipt_json: string; receipt_sha256: string; receipt_origin: string; policy_sha256: string;
  }>("SELECT receipt_json, receipt_sha256, receipt_origin, policy_sha256 FROM discovery_board_receipts WHERE provider=? AND board_id=?", ["greenhouse", policyBoardId]);
  assert.equal(storedReceipt?.receipt_origin, "admission_policy");
  assert.equal(storedReceipt?.policy_sha256, policyHash);
  assert.equal(await sha256(canonicalJson(JSON.parse(storedReceipt!.receipt_json))), storedReceipt?.receipt_sha256,
    "the local D1 metadata-only policy receipt has its real canonical receipt digest");
  const [storedPolicy] = await fixture.driver.query<{ policy_json: string; policy_version: string }>(
    "SELECT policy_json, policy_version FROM discovery_policy_grants WHERE policy_sha256=?", [policyHash],
  );
  assert.equal(storedPolicy?.policy_version, DISCOVERY_ADMISSION_POLICY_VERSION);
  assert.equal(await sha256(canonicalJson(JSON.parse(storedPolicy!.policy_json))), policyHash,
    "the receipt references the actual locally granted policy hash");

  const [rawJob] = await fixture.driver.query<{
    summary: string; description: string; status: string; closed_at: string | null; canonical_url: string; apply_url: string;
  }>("SELECT summary, description, status, closed_at, canonical_url, apply_url FROM jobs WHERE id=?", [closedJob.id]);
  const [rawChange] = await fixture.driver.query<{ description: string; title: string; source_url: string }>(
    "SELECT description, title, source_url FROM changes WHERE id=?", [closedChange.id],
  );
  assert.equal(rawJob?.summary, sourceTextSentinel);
  assert.equal(rawJob?.description, sourceTextSentinel);
  assert.equal(rawChange?.description, sourceTextSentinel);

  // Give the explicit fixture scope the most permissive export treatment so only
  // the policy receipt can explain source-text withholding in this regression.
  const scopes = new Map(fixture.scopes);
  scopes.set(policyBoardId, ATTRIBUTION_SCOPE);
  const snapshot = await buildSnapshot({
    driver: fixture.driver,
    scopes,
    generatedAt: "2026-09-30T12:31:00.000Z",
    runId: "publish:local-policy-projection-probe",
  });
  const projectedJob = snapshot.jobs.find((row) => row.id === closedJob.id);
  assert.ok(projectedJob, "the policy-derived closed row remains in the canonical snapshot");
  const projectedChange = snapshot.changes.find((row) => row.id === closedChange.id);
  assert.ok(projectedChange, "the policy-derived canonical close event remains in snapshot history");
  assert.deepEqual({
    summary: projectedJob.summary,
    description: projectedJob.description,
    changeDescription: projectedChange.description,
  }, {
    summary: "",
    description: undefined,
    changeDescription: "",
  }, "a real metadata-only policy receipt withholds source text from both public projections");
  assert.equal(projectedJob.status, "closed");
  assert.equal(projectedJob.closed_at, closedJob.closed_at);
  assert.equal(projectedJob.canonical_url, closedJob.canonical_url);
  assert.equal(projectedJob.apply_url, closedJob.apply_url);
  assert.equal(projectedChange.title, rawChange?.title);
  assert.equal(projectedChange.source_url, rawChange?.source_url);
  assert.equal(JSON.stringify(snapshot).includes(sourceTextSentinel), false,
    "the unique source-text sentinel is absent from all public snapshot projections");

  const projectedLegacy = snapshot.jobs.find((row) => row.id === legacyJob.id);
  assert.ok(projectedLegacy);
  assert.equal(projectedLegacy.summary, legacyJob.summary, "the lawful legacy summary remains unchanged");
  assert.equal(projectedLegacy.description, legacyJob.description,
    "the lawful legacy full description remains unchanged on its attributed board");
  const [internalJobAfter] = await fixture.driver.query<{ summary: string; description: string }>(
    "SELECT summary, description FROM jobs WHERE id=?", [closedJob.id],
  );
  const [internalChangeAfter] = await fixture.driver.query<{ description: string }>(
    "SELECT description FROM changes WHERE id=?", [closedChange.id],
  );
  assert.deepEqual(internalJobAfter, { summary: sourceTextSentinel, description: sourceTextSentinel },
    "withholding is projection-only and does not rewrite canonical job storage");
  assert.deepEqual(internalChangeAfter, { description: sourceTextSentinel },
    "withholding is projection-only and does not rewrite retained change history");
});
