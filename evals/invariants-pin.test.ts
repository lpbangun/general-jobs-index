// Invariant pins: machine checks that a mission invariant is present in the
// ACTUAL code path, so a refactor cannot quietly drop it.
//
// The pins are source regexes bound to the function the runtime calls — they
// complement (never replace) the behavioral tests. Later workers extend this
// file with their own invariant pins.
//
// Run both ways on purpose (VAL-INV-006/007 evidence line + the main suite):
//   pnpm exec tsx --test evals/invariants-pin.test.ts
//   pnpm test            (via tests/invariants-pin.test.ts, the same shim pattern
//                         evals/golden-queries.test.ts uses)
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isCompleteProviderPayload } from "../src/lib/ats-adapters";
import { decodeChangeCursor, encodeChangeCursor } from "../src/lib/change-feed-contract";
import {
  MASS_DELETION_GUARD,
  assessCanonicalSnapshot,
  jobsToCloseAfterFetch,
  planCanonicalClosures,
} from "../src/lib/ingestion-core";
import {
  type RefreshRunStore,
  executeRefreshOnce,
  phaseRefreshRunKey,
  validRunKey,
} from "../src/lib/refresh-idempotency";

function source(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), "utf8");
}

/** Comments stripped, so a pin never matches its own documentation. */
function code(relativePath: string): string {
  return source(relativePath)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/** Every file under a repo-relative directory, as repo-relative paths. */
function listFilesUnder(relativeDirectory: string): string[] {
  const root = fileURLToPath(new URL(`../${relativeDirectory}/`, import.meta.url));
  const files: string[] = [];
  const walk = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(join(directory, entry.name), `${relative}/`);
      else if (entry.isFile()) files.push(relative);
    }
  };
  walk(root, `${relativeDirectory}/`);
  return files.sort();
}

// VAL-INV-008: never auto-ingest pending (or retired) boards.
test("manifest pin: ingest selection filters review_status == approved", () => {
  const manifest = source("src/ingest/manifest.ts");
  const runner = code("src/ingest/run.ts");

  // The selection function the runner calls carries the approved-only filter.
  const selection = manifest.slice(manifest.indexOf("export function selectApprovedBoards"));
  assert.ok(selection.length > 0, "selectApprovedBoards is missing from src/ingest/manifest.ts");
  assert.match(selection, /entry\.review_status === "approved"/);
  assert.match(selection, /reason: "not_approved"/);

  // The runner selects through that function and fetches only its `approved` set.
  assert.match(runner, /const \{ approved, skipped \} = selectApprovedBoards\(entries\)/);
  assert.match(runner, /processSequentiallyIsolated\(\s*approved,/);
  assert.doesNotMatch(
    runner,
    /processSequentiallyIsolated\(\s*entries,/,
    "the fetch loop must iterate the approved selection, not the raw manifest",
  );
});

// VAL-INV-006: completeness gate + MASS_DELETION_GUARD (+ zero-mutation and
// null-observation paths) — constants, comparisons, and the quarantine branch.
test("guard pin: MASS_DELETION_GUARD frozen 20/10/0.5 with STRICT > ratio and >= thresholds", () => {
  assert.deepEqual(MASS_DELETION_GUARD, {
    minimumExistingOpen: 20,
    minimumMissing: 10,
    maximumAcceptedMissingRatio: 0.5,
  });

  const core = code("src/lib/ingestion-core.ts");
  assert.match(core, /existing >= MASS_DELETION_GUARD\.minimumExistingOpen/);
  assert.match(core, /missingCount >= MASS_DELETION_GUARD\.minimumMissing/);
  assert.match(core, /missingRatio > MASS_DELETION_GUARD\.maximumAcceptedMissingRatio/);
  assert.doesNotMatch(core, /missingRatio >= MASS_DELETION_GUARD\.maximumAcceptedMissingRatio/);
  assert.doesNotMatch(core, /existing > MASS_DELETION_GUARD\.minimumExistingOpen/);
  assert.doesNotMatch(core, /missingCount > MASS_DELETION_GUARD\.minimumMissing/);

  // Boundary behavior (contract decision #20): exactly 0.5 closes; one more missing quarantines.
  // assessCanonicalSnapshot(existingOpen, observedOpen) ⇒ missing = existing - observed.
  assert.equal(assessCanonicalSnapshot(20, 10).status, "accepted"); // missing 10 ⇒ ratio exactly 0.5
  assert.equal(assessCanonicalSnapshot(20, 9).status, "quarantined"); // missing 11 ⇒ ratio > 0.5
  assert.equal(assessCanonicalSnapshot(19, 0).status, "accepted"); // below the existing-open floor
  assert.equal(assessCanonicalSnapshot(20, 11).status, "accepted"); // below the missing floor

  // Quarantine ⇒ closingJobIds [] (zero job mutation) with a truthful receipt count.
  const existing = Array.from({ length: 21 }, (_, index) => ({
    id: `job_${index}`,
    externalId: `ext_${index}`,
    status: "verified_open",
  }));
  const quarantined = planCanonicalClosures(existing, ["ext_0"]);
  assert.equal(quarantined.assessment.status, "quarantined");
  assert.equal(quarantined.assessment.reason, "mass_deletion_guard");
  assert.deepEqual(quarantined.closingJobIds, []);
  assert.deepEqual(quarantined.closingExternalIds, []);
  assert.equal(quarantined.assessment.observedOpenCount, 1);
  assert.equal(quarantined.assessment.existingOpenCount, 21);
  assert.match(core, /closingJobIds: \[\] as string\[\]/);
});

test("guard pin: jobsToCloseAfterFetch null observation returns [] (absence cannot be inferred)", () => {
  const core = source("src/lib/ingestion-core.ts");
  assert.match(core, /if \(observedExternalIds === null\) return \[\]/);
  assert.match(core, /Absence cannot be inferred/);

  const existing = [
    {
      id: "job_1",
      provider: "greenhouse" as const,
      sourceId: "source_1",
      externalId: "ext_1",
      status: "verified_open",
    },
  ];
  const scope = { provider: "greenhouse" as const, sourceId: "source_1" };
  assert.deepEqual(jobsToCloseAfterFetch(existing, scope, null), []);
  assert.deepEqual(jobsToCloseAfterFetch(existing, scope, []), ["job_1"]);
});

test("guard pin: completeness gate per-family strictness markers + incomplete-payload classification", () => {
  const adapters = source("src/lib/ats-adapters.ts");
  const store = code("src/lib/canonical-refresh-store.ts");

  // The throw (adapters) and the classification (persistence) live in different
  // files — pin both halves, or one half can be dropped silently.
  assert.ok(adapters.includes("returned an incomplete payload"));
  assert.ok(adapters.includes("Incomplete payload: conflicting duplicate external id "));
  assert.match(store, /\/incomplete payload\/i\.test\(message\)/);
  assert.match(store, /return "incomplete_payload"/);

  // Bind the per-family markers to the gate function itself.
  const gateStart = adapters.indexOf("export function isCompleteProviderPayload");
  const gateEnd = adapters.indexOf("type SmartRecruitersListItem");
  assert.ok(gateStart > 0 && gateEnd > gateStart, "isCompleteProviderPayload must be a real function");
  const gate = adapters.slice(gateStart, gateEnd);

  // personio: strict XML parse of the raw string payload.
  assert.match(gate, /provider === "personio"/);
  assert.match(gate, /parsePersonioPositions\(payload\)/);
  // smartrecruiters: active + PUBLIC + https posting/apply + jobDescription text.
  assert.ok(gate.includes("job.active === true"));
  assert.ok(gate.includes('text(job.visibility) === "PUBLIC"'));
  assert.ok(gate.includes("text(job.postingUrl)"));
  assert.ok(gate.includes("text(job.applyUrl)"));
  assert.ok(gate.includes("text(object(object(object(job.jobAd).sections).jobDescription).text)"));
  // workable: dead-state exclusion, URL-structure match, conflicting-duplicate ⇒ false.
  assert.match(gate, /\^\(\?:draft\|closed\|archived\|internal\|confidential\)\$/);
  assert.ok(gate.includes("workableUrlMatches(canonicalUrl, externalId, false)"));
  assert.ok(gate.includes("workableUrlMatches(applicationUrl, externalId, true)"));
  assert.ok(gate.includes("if (prior && prior !== identity) return false;"));
  // ashby / greenhouse / lever: id + title + https url.
  assert.ok(gate.includes("text(job.jobUrl)"));
  assert.ok(gate.includes("text(job.absolute_url)"));
  assert.ok(gate.includes("text(job.hostedUrl || job.applyUrl)"));
  // recruitee: published + https careers/apply urls.
  assert.ok(gate.includes('text(job.status).toLowerCase() === "published"'));
  assert.ok(gate.includes("text(job.careers_url)"));
  assert.ok(gate.includes("text(job.careers_apply_url)"));

  // Behavioral sanity on the gate itself (the full matrix lives in tests/).
  assert.equal(
    isCompleteProviderPayload("greenhouse", {
      jobs: [{ id: "1", title: "T", absolute_url: "https://boards.greenhouse.io/acme/jobs/1" }],
    }),
    true,
  );
  assert.equal(isCompleteProviderPayload("greenhouse", { jobs: [{ id: "1", title: "T" }] }), false);
  assert.equal(isCompleteProviderPayload("smartrecruiters", [{ id: "1", name: "T", active: false }]), false);
  assert.equal(isCompleteProviderPayload("personio", "<positions><position>"), false);
});

// VAL-INV-007: idempotent runKey + exclusive (occurredAt,id) cursors + 410.
test("idempotency pin: runKey regex samples, replay never re-runs work, phase keys separated", async () => {
  const idempotency = source("src/lib/refresh-idempotency.ts");
  assert.match(idempotency, /\^\[A-Za-z0-9\]\[A-Za-z0-9\._:-\]\{7,127\}\$/);

  for (const key of ["refresh-run-000001", "cycle-2026.09.23T18:00:00Z", "A1._:-abcd", "a".repeat(128)]) {
    assert.equal(validRunKey(key), true, `${key} must be a valid run key`);
  }
  for (const key of [
    "",
    "abcdefg",
    "-abcdefgh",
    ".abcdefgh",
    "abcdefgh ",
    "abcdefgh/x",
    "abcdefgh?",
    "abcdefgh\n",
    "a".repeat(129),
  ]) {
    assert.equal(validRunKey(key), false, `${JSON.stringify(key)} must be an invalid run key`);
  }

  type Body = { ok: boolean };
  const stored = { completed: true, httpStatus: 200, body: { ok: true } };
  let workCalls = 0;
  const work = async () => {
    workCalls += 1;
    return { completed: false, httpStatus: 200, body: { ok: false } };
  };

  await assert.rejects(
    () =>
      executeRefreshOnce(
        "bad",
        { claim: async () => true, read: async () => null, complete: async () => {} },
        work,
      ),
    /Invalid Idempotency-Key\./,
  );

  // Completed run key ⇒ replay of the STORED response, work() not re-run.
  const replayStore: RefreshRunStore<Body> = {
    claim: async () => false,
    read: async () => stored,
    complete: async () => {
      throw new Error("complete must not run on a replay");
    },
  };
  const replayed = await executeRefreshOnce("refresh-run-000002", replayStore, work);
  assert.equal(replayed.kind, "replayed");
  assert.equal(workCalls, 0, "replay must not re-run work()");
  if (replayed.kind === "replayed") assert.deepEqual(replayed.response, stored);

  // Claim lost and nothing completed yet ⇒ duplicate_in_progress, work() not run.
  const inProgressStore: RefreshRunStore<Body> = {
    claim: async () => false,
    read: async () => null,
    complete: async () => {},
  };
  const inProgress = await executeRefreshOnce("refresh-run-000003", inProgressStore, work);
  assert.equal(inProgress.kind, "duplicate_in_progress");
  assert.equal(workCalls, 0, "an in-flight run must not re-run work()");

  // First writer wins ⇒ work runs and the completion is durable.
  let completedWith: unknown = null;
  const freshStore: RefreshRunStore<Body> = {
    claim: async () => true,
    read: async () => null,
    complete: async (_runKey, response) => {
      completedWith = response;
    },
  };
  const executed = await executeRefreshOnce("refresh-run-000004", freshStore, work);
  assert.equal(executed.kind, "executed");
  assert.equal(workCalls, 1);
  assert.deepEqual(completedWith, { completed: true, httpStatus: 200, body: { ok: false } });

  // Phase keys: deterministic, phase-separated, 64-hex (ported formula, decision #21).
  const canonicalA = await phaseRefreshRunKey("refresh-run-000005", "canonical");
  const canonicalB = await phaseRefreshRunKey("refresh-run-000005", "canonical");
  const discovery = await phaseRefreshRunKey("refresh-run-000005", "discovery");
  assert.equal(canonicalA, canonicalB, "phase keys must be deterministic");
  assert.notEqual(canonicalA, discovery, "phases must be separated");
  assert.match(canonicalA, /^canonical:[0-9a-f]{64}$/);
  assert.match(discovery, /^discovery:[0-9a-f]{64}$/);
});

test("changefeed pin: v1.<base64url({t,i})> cursors, exclusive (occurred_at,id) SQL, 410 recovery", () => {
  const checkpoint = {
    occurredAt: "2026-09-23T00:00:00.000Z",
    id: "change_open_job_1_0123456789abcdef",
  };
  const cursor = encodeChangeCursor(checkpoint);
  assert.match(cursor, /^v1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeChangeCursor(cursor), checkpoint);

  const feed = code("src/lib/change-feed.ts");
  assert.match(feed, /occurred_at > \? OR \(occurred_at = \? AND id > \?\)/);
  assert.match(feed, /ORDER BY occurred_at ASC, id ASC/);
  assert.match(feed, /limit \+ 1/);
  assert.match(feed, /"checkpoint_expired"/);
  assert.match(feed, /\b410\b/);
  assert.ok(
    feed.includes(
      "This checkpoint predates the retained change history. Run a fresh jobs query and restart from its generated_at.",
    ),
  );
});

// VAL-INV-009: US-eligible kept + honestly labeled; no silent geography drops.
test("geography pin: isUsEligible gate, geography_status on every jobs write, honest label", () => {
  assert.match(source("src/lib/job-normalization.ts"), /export function isUsEligible/);
  assert.match(
    code("src/lib/canonical-refresh-store.ts"),
    /import \{ isUsEligible, retainCanonicalPostingBody \} from "\.\/job-normalization"/,
  );
  assert.match(
    source("src/db/schema.sql"),
    /geography_status IN \('us_location', 'remote_us', 'remote_unspecified_global'\)/,
  );

  // Every jobs write site either INSERTs the label or keeps it in step on content updates.
  let writeSites = 0;
  for (const file of listFilesUnder("src")) {
    const text = source(file);
    for (const match of text.matchAll(/`([^`]*)`/g)) {
      const statement = match[1];
      const inserts = /\bINSERT(?: OR (?:IGNORE|REPLACE))? INTO jobs\b/.test(statement);
      const updates = /\bUPDATE jobs SET\b/.test(statement);
      if (!inserts && !updates) continue;
      writeSites += 1;
      if (inserts) {
        assert.match(statement, /geography_status/, `${file}: every jobs INSERT must write geography_status`);
        continue;
      }
      if (/\b(?:title|location|description|summary|remote_status|role_family|sector)=\?/.test(statement)) {
        assert.match(statement, /geography_status=\?/, `${file}: a content UPDATE must keep geography_status in step`);
      }
    }
  }
  assert.ok(writeSites >= 3, `expected the jobs write sites, found ${writeSites}`);

  // The served/docs surface carries the honest dataset label.
  assert.ok(
    source("llms.txt").includes("US-eligible postings, including global/unspecified remote"),
    "llms.txt must carry the dataset label",
  );

  // No geography-keyed drop path anywhere under src/ (VAL-INV-009 sweep).
  for (const file of listFilesUnder("src")) {
    for (const line of source(file).split("\n")) {
      if (/geography/i.test(line) && /drop|discard|filter out|skip/i.test(line)) {
        assert.fail(`${file}: geography drop path — ${line.trim()}`);
      }
    }
  }
});

// D6 / VAL-BUILD-003: the invariant checker carries the four decided rule groups.
test("lint pin: check-invariants.mjs has the four rule groups and no force-push check", () => {
  const checker = source("scripts/check-invariants.mjs");
  assert.ok(checker.includes("Ported from oh-shi"), "(a) MIT header rule missing");
  assert.ok(checker.includes("tests/fixtures/forbidden-hosts.json"), "(b) link-only host rule missing");
  assert.ok(checker.includes("fit[-_ ]?score"), "(c) forbidden-tech rule missing");
  assert.ok(checker.includes("AKIA"), "(d) secret rule missing");
  // Decision #58: the checker documents the decision and never inspects history.
  assert.match(checker, /no force[- ]?push checking/i);
  assert.doesNotMatch(checker, /execFileSync\(\s*"git",\s*\[\s*"(?:log|reflog|rev-list|push)"/);
});

// VAL-INV-013: no-force-push is written process policy, not a monitored control.
test("process pin: no-force-push policy text in AGENTS.md and README.md (linear history)", () => {
  assert.match(source("AGENTS.md"), /force[- ]?push/i);
  assert.match(source("README.md"), /force[- ]?push/i);
  assert.match(source("AGENTS.md"), /linear/i);
});

// Scheduled units are checked-in documentation and are never enabled.
test("systemd pin: general-jobs-index units are checked in and documented as never enabled", () => {
  const service = source("deploy/systemd/general-jobs-index.service");
  const timer = source("deploy/systemd/general-jobs-index.timer");
  const readme = source("deploy/systemd/README.md");

  assert.match(service, /\[Unit\]/);
  assert.match(service, /ExecStart=.*pnpm ingest/);
  assert.match(service, /run-key/i);
  assert.match(timer, /OnCalendar=/);
  assert.match(timer, /Unit=general-jobs-index\.service/);
  assert.match(readme, /never enabled|not enabled/i);
});
