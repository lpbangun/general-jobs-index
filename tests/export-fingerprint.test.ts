// Snapshot fingerprint semantics (VAL-PUB-009/019/020).
//
// The fingerprint is the PORTED `ingestion-core.snapshotFingerprint` helper over
// the export rows' canonical lines (decision #42): content-addressed, stable
// across a no-change re-publish, and different as soon as any exported field
// changes — which is what lets the verification step catch a build that keeps the
// row count but loses content.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { snapshotFingerprint } from "../src/lib/ingestion-core";
import { exportFingerprint } from "../src/publish/exports";
import { buildSnapshot } from "../src/publish/snapshot";
import { installFetchThrower, type FetchJail } from "./helpers/fetch-jail";
import { createPublishFixture, type PublishFixture } from "./helpers/publish";
import { FIXTURE_SECOND_CYCLE_TIME, FIXTURE_SECOND_RUN_KEY } from "./helpers/serve";

type Row = Record<string, unknown>;
type ChangesFile = { meta: Row; changes: Row[] };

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

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.length > 0);
}

async function changesFile(): Promise<ChangesFile> {
  return JSON.parse(await fixture.readText(fixture.paths.changesExport)) as ChangesFile;
}

let firstFingerprint = "";
let firstRunId = "";
let firstRows: string[] = [];

test("the recorded fingerprint is the ported helper over the exported rows", async () => {
  const result = await fixture.publish();
  firstFingerprint = result.fingerprint;
  firstRunId = result.runId;
  const text = await fixture.readText(fixture.paths.jobsExport);
  firstRows = lines(text);

  // Same bytes in ⇒ same digest out: the helper is the fingerprint source.
  assert.equal(snapshotFingerprint(firstRows), result.fingerprint);
  assert.equal(exportFingerprint(firstRows), result.fingerprint);
  const file = await changesFile();
  assert.equal(file.meta.snapshot_fingerprint, result.fingerprint);
  const [receipt] = await fixture.driver.query<{ metrics_json: string }>(
    "SELECT metrics_json FROM ingestion_runs WHERE run_key=?",
    [result.runId],
  );
  assert.equal((JSON.parse(receipt.metrics_json) as Row).snapshot_fingerprint, result.fingerprint);
});

test("VAL-PUB-020 no-change re-publish byte-identical modulo meta.generated_at/snapshot_run_id", async () => {
  const second = await fixture.publish();
  assert.equal(second.fingerprint, firstFingerprint, "the fingerprint moved with no content change");
  assert.equal(second.counts.jobs, firstRows.length);
  assert.deepEqual(lines(await fixture.readText(fixture.paths.jobsExport)), firstRows);

  const file = await changesFile();
  assert.equal(file.meta.snapshot_fingerprint, firstFingerprint);
  // Only the two declared meta fields may differ between the two publishes.
  const previous = JSON.parse(
    await fixture.readText(`${fixture.root}/exports/changes.json`),
  ) as ChangesFile;
  const normalize = (value: ChangesFile) => ({
    ...value,
    meta: { ...value.meta, generated_at: "x", snapshot_run_id: "x" },
  });
  assert.deepEqual(normalize(file), normalize(previous));
  assert.notEqual(second.runId, firstRunId);
});

test("VAL-PUB-019 the fingerprint changes when the content changes", async () => {
  await fixture.runCycle({ runKey: FIXTURE_SECOND_RUN_KEY, at: FIXTURE_SECOND_CYCLE_TIME });
  const result = await fixture.publish();
  assert.notEqual(result.fingerprint, firstFingerprint, "a changed state reported the old fingerprint");
  assert.equal(snapshotFingerprint(lines(await fixture.readText(fixture.paths.jobsExport))), result.fingerprint);
  assert.ok(result.counts.jobs > firstRows.length, "the second cycle added no rows");
});

test("VAL-PUB-009 a same-count content change aborts the publish", async () => {
  const before = {
    snapshot: await fixture.sha256(fixture.paths.liveSnapshot),
    jobs: await fixture.sha256(fixture.paths.jobsExport),
    changes: await fixture.sha256(fixture.paths.changesExport),
  };
  const attempt = await fixture.attempt({
    builder: async (source) => {
      const document = await buildSnapshot(source);
      const tampered = { ...document.jobs[0], title: "Tampered title" };
      document.jobs[0] = tampered;
      // The build's own digest stays honest: the count still matches, so only
      // the content comparison can catch it.
      document.meta.snapshot_fingerprint = exportFingerprint(document.jobs.map((row) => JSON.stringify(row)));
      return document;
    },
  });
  assert.equal(attempt.ok, false, "a tampered build must abort the publish");
  const error = (attempt as { ok: false; error: Error }).error;
  assert.match(error.message, /fingerprint mismatch/i);
  const fingerprints = error.message.match(/fnv1a32:[0-9a-f]{8}:\d+/g) ?? [];
  assert.equal(fingerprints.length, 2, `expected both fingerprints in: ${error.message}`);
  assert.notEqual(fingerprints[0], fingerprints[1]);

  assert.equal(await fixture.sha256(fixture.paths.liveSnapshot), before.snapshot);
  assert.equal(await fixture.sha256(fixture.paths.jobsExport), before.jobs);
  assert.equal(await fixture.sha256(fixture.paths.changesExport), before.changes);
});
