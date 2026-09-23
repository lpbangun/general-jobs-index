import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MASS_DELETION_GUARD,
  assessCanonicalSnapshot,
  attemptWithFallback,
  changeEventId,
  groupSourcesByCompany,
  jobIdentity,
  jobsToCloseAfterFetch,
  planCanonicalClosures,
  processSequentiallyIsolated,
  refreshOutcome,
  snapshotFingerprint,
  stableIdentityHash,
} from "../src/lib/ingestion-core";

test("the mass-deletion guard thresholds are the ported literals", () => {
  assert.deepEqual(MASS_DELETION_GUARD, {
    minimumExistingOpen: 20,
    minimumMissing: 10,
    maximumAcceptedMissingRatio: 0.5,
  });
});

test("the quarantine boundary matrix uses strict > on the missing ratio", () => {
  const rows: Array<[number, number, "accepted" | "quarantined"]> = [
    [20, 10, "accepted"], // exactly 0.5 closes normally
    [20, 11, "quarantined"],
    [21, 10, "accepted"], // 10/21 = 0.476
    [21, 11, "quarantined"],
    [100, 50, "accepted"],
    [100, 51, "quarantined"],
    [20, 9, "accepted"], // below the minimum-missing leg
    [19, 10, "accepted"], // below the minimum-existing leg
    [20, 2, "accepted"],
    [0, 0, "accepted"],
    [20, 0, "accepted"],
    [20, 20, "quarantined"],
  ];
  for (const [existing, missing, status] of rows) {
    const assessment = assessCanonicalSnapshot(existing, existing - missing);
    assert.equal(assessment.status, status, `existing=${existing} missing=${missing}`);
    assert.equal(assessment.existingOpenCount, existing);
    assert.equal(assessment.missingCount, missing);
    assert.equal(assessment.reason, status === "quarantined" ? "mass_deletion_guard" : null);
    assert.ok(Math.abs(assessment.missingRatio - (existing ? missing / existing : 0)) < 1e-12);
  }
});

test("negative or fractional observations are clamped to zero", () => {
  const assessment = assessCanonicalSnapshot(-5, -2);
  assert.equal(assessment.existingOpenCount, 0);
  assert.equal(assessment.observedOpenCount, 0);
  assert.equal(assessment.missingCount, 0);
  assert.equal(assessment.status, "accepted");
  const fractional = assessCanonicalSnapshot(20.7, 10.2);
  assert.equal(fractional.existingOpenCount, 20);
  assert.equal(fractional.observedOpenCount, 10);
});

test("a quarantined snapshot closes nothing and keeps a truthful observed count", () => {
  const existing = Array.from({ length: 25 }, (_, index) => ({
    id: `job-${index}`,
    externalId: `ext-${index}`,
    status: "verified_open",
  }));
  const observed = existing.slice(0, 12).map((job) => job.externalId);
  const plan = planCanonicalClosures(existing, observed);
  assert.equal(plan.assessment.status, "quarantined");
  assert.equal(plan.assessment.observedOpenCount, 12);
  assert.equal(plan.assessment.missingCount, 13);
  assert.deepEqual(plan.closingJobIds, []);
  assert.deepEqual(plan.closingExternalIds, []);
});

test("an accepted snapshot closes exactly the missing source identities", () => {
  const existing = [
    { id: "job-1", externalId: "ext-1", status: "verified_open" },
    { id: "job-2", externalId: "ext-2", status: "verified_open" },
    { id: "job-3", externalId: "ext-3", status: "closed" },
  ];
  const plan = planCanonicalClosures(existing, ["ext-1"]);
  assert.equal(plan.assessment.status, "accepted");
  assert.deepEqual(plan.closingJobIds, ["job-2"]);
  assert.deepEqual(plan.closingExternalIds, ["ext-2"]);
  assert.equal(plan.assessment.observedOpenCount, 1);
  assert.equal(plan.assessment.existingOpenCount, 2);
});

test("a null observation never infers closures", () => {
  const existing = [
    { id: "job-1", provider: "ashby" as const, sourceId: "acme", externalId: "ext-1", status: "verified_open" },
    { id: "job-2", provider: "ashby" as const, sourceId: "acme", externalId: "ext-2", status: "closed" },
  ];
  assert.deepEqual(jobsToCloseAfterFetch(existing, { provider: "ashby", sourceId: "acme" }, null), []);
  assert.deepEqual(
    jobsToCloseAfterFetch(existing, { provider: "ashby", sourceId: "acme" }, ["ext-1"]),
    []
  );
  assert.deepEqual(
    jobsToCloseAfterFetch(existing, { provider: "ashby", sourceId: "other" }, ["ext-1"]),
    []
  );
  assert.deepEqual(
    jobsToCloseAfterFetch(
      [
        { id: "job-1", provider: "ashby", sourceId: "acme", externalId: "ext-1", status: "verified_open" },
        { id: "job-2", provider: "ashby", sourceId: "acme", externalId: "ext-2", status: "verified_open" },
      ],
      { provider: "ashby", sourceId: "acme" },
      ["ext-1"]
    ),
    ["job-2"]
  );
});

test("snapshot fingerprints are order-insensitive and duplicate-insensitive", () => {
  const first = snapshotFingerprint(["b", "a", "a", " c "]);
  const second = snapshotFingerprint(["c", "a", "b"]);
  assert.equal(first, second);
  assert.match(first, /^fnv1a32:[0-9a-f]{8}:3$/);
  assert.notEqual(first, snapshotFingerprint(["a", "b"]));
  assert.equal(snapshotFingerprint([]), "fnv1a32:811c9dc5:0");
  assert.equal(snapshotFingerprint(["", "  "]), "fnv1a32:811c9dc5:0");
});

test("job identity and change event ids are deterministic", () => {
  assert.equal(jobIdentity("ashby", "acme", "ext-1"), "ashby:acme:ext-1");
  const open = changeEventId("open", "job-1", "revision-a");
  assert.equal(open, changeEventId("open", "job-1", "revision-a"));
  assert.notEqual(open, changeEventId("close", "job-1", "revision-a"));
  assert.notEqual(open, changeEventId("open", "job-2", "revision-a"));
  assert.notEqual(open, changeEventId("open", "job-1", "revision-b"));
  assert.match(open, /^change_open_job-1_[0-9a-f]{16}$/);
  assert.equal(stableIdentityHash("x"), stableIdentityHash("x"));
  assert.match(stableIdentityHash("x"), /^[0-9a-f]{16}$/);
});

test("refresh outcome reports partial success and the threshold leg", () => {
  assert.deepEqual(refreshOutcome([]), {
    successes: 0,
    failures: 0,
    partialSuccess: false,
    meetsThreshold: false,
  });
  assert.deepEqual(refreshOutcome([{ status: "success" }, { status: "failed" }]), {
    successes: 1,
    failures: 1,
    partialSuccess: true,
    meetsThreshold: true,
  });
  assert.deepEqual(refreshOutcome([{ status: "success" }, { status: "failed" }], 0.75), {
    successes: 1,
    failures: 1,
    partialSuccess: true,
    meetsThreshold: false,
  });
  assert.deepEqual(refreshOutcome([{ status: "success" }, { status: "success" }]), {
    successes: 2,
    failures: 0,
    partialSuccess: false,
    meetsThreshold: true,
  });
});

test("sequential isolation keeps processing after a failure", async () => {
  const processed: number[] = [];
  const recorded: number[] = [];
  const result = await processSequentiallyIsolated(
    [1, 2, 3, 4],
    async (value) => {
      processed.push(value);
      if (value === 2) throw new Error("boom");
      return value * 10;
    },
    async (value) => {
      recorded.push(value);
      throw new Error("bookkeeping failure must not stop the run");
    }
  );
  assert.deepEqual(processed, [1, 2, 3, 4]);
  assert.deepEqual(recorded, [2]);
  assert.deepEqual(result.results, [10, 30, 40]);
  assert.equal(result.failures.length, 1);
  assert.equal((result.failures[0].error as Error).message, "boom");
});

test("attemptWithFallback returns the fallback value on failure", async () => {
  assert.equal(await attemptWithFallback(async () => "ok", () => "fallback"), "ok");
  assert.equal(
    await attemptWithFallback(async () => { throw new Error("boom"); }, () => "fallback"),
    "fallback"
  );
});

test("sources group by company id in encounter order", () => {
  const grouped = groupSourcesByCompany([
    { companyId: "b", id: 1 },
    { companyId: "a", id: 2 },
    { companyId: "b", id: 3 },
  ]);
  assert.deepEqual(grouped, [
    [{ companyId: "b", id: 1 }, { companyId: "b", id: 3 }],
    [{ companyId: "a", id: 2 }],
  ]);
});
