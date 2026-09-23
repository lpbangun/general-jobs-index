// Refresh-store integration tests: unsafe snapshots (VAL-LIFE-015…022).
//
// Every vector is produced by the REAL ported code — `fetchCanonicalBoard` with an
// injected stub fetcher (the fetch-thrower jail is armed so nothing can reach the
// network) or the ported parser/dedupe — and then handed to
// `persistCanonicalFailure`. Each case proves row-for-row zero job mutation, the
// exact quarantine receipt, and the `board_sources` bookkeeping.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  dedupeNormalizedJobs,
  fetchCanonicalBoard,
  isCompleteProviderPayload,
} from "../src/lib/ats-adapters";
import {
  persistCanonicalFailure,
  persistCanonicalSource,
  type CanonicalBoardSource,
} from "../src/lib/canonical-refresh-store";
import { snapshotFingerprint } from "../src/lib/ingestion-core";
import { parsePersonioPositions } from "../src/lib/personio-xml";
import type { AtsProvider } from "../src/lib/provider-types";
import type { MiniflareD1Driver } from "../src/db/d1-driver";
import { createTestDatabase, type TestDatabase } from "./helpers/d1";
import { installFetchThrower, requestUrl, type FetchInput } from "./helpers/fetch-jail";
import {
  assertZeroJobMutation,
  boardSourceRow,
  dumpJobState,
  normalizedJob,
  seedBoardSource,
  snapshotRows,
} from "./helpers/lifecycle";

let db: TestDatabase;
let driver: MiniflareD1Driver;
let jail: ReturnType<typeof installFetchThrower>;

before(async () => {
  db = await createTestDatabase();
  driver = db.driver;
  jail = installFetchThrower();
});
after(async () => {
  jail.restore();
  await db.dispose();
});

const SEED_NOW = "2026-09-20T10:00:00.000Z";
const QUARANTINE_NOW = "2026-09-24T10:00:00.000Z";

/** A stub `fetcher` that serves one canned body and records the URLs asked for. */
function stubFetcher(body: string, contentType = "application/json") {
  const calls: string[] = [];
  const fetcher = (async (input: FetchInput) => {
    calls.push(requestUrl(input));
    return new Response(body, { status: 200, headers: { "content-type": contentType } });
  }) as typeof fetch;
  return { fetcher, calls };
}

/** Run the REAL adapter against a canned body and return the error it raises. */
async function adapterFailure(
  provider: AtsProvider,
  boardId: string,
  body: string,
  contentType = "application/json",
): Promise<Error> {
  const { fetcher } = stubFetcher(body, contentType);
  try {
    await fetchCanonicalBoard(provider, boardId, fetcher);
  } catch (error) {
    assert.ok(error instanceof Error, `${provider} adapter must raise an Error`);
    return error;
  }
  throw new Error(`${provider} ${boardId}: fixture passed the gate but had to fail it`);
}

/**
 * The exact error `fetchCanonicalBoard` raises when the ported completeness gate
 * rejects a payload (ats-adapters.ts: `${provider} board ${boardId} returned an
 * incomplete payload`). Used for the list-gate vectors that the SmartRecruiters
 * paged adapter validates inside its own list/detail checks.
 */
function incompletePayloadError(provider: AtsProvider, boardId: string): Error {
  return new Error(`${provider} board ${boardId} returned an incomplete payload`);
}

type UnsafeCase = {
  source: CanonicalBoardSource & { employer?: string };
  refreshRunId: string;
  error: Error;
  expectedReason: "incomplete_payload" | "parser_error";
  seededOpen?: number;
};

async function assertUnsafeQuarantine(options: UnsafeCase): Promise<void> {
  const seededOpen = options.seededOpen ?? 3;
  await seedBoardSource(driver, options.source);
  const seeded = Array.from({ length: seededOpen }, (_, index) =>
    normalizedJob(`${options.source.id}-seed-${index}`),
  );
  if (seeded.length) {
    await persistCanonicalSource(
      driver,
      options.source,
      seeded,
      SEED_NOW,
      `${options.refreshRunId}-seed`,
    );
  }
  const before = await dumpJobState(driver);
  const result = await persistCanonicalFailure(
    driver,
    options.source,
    QUARANTINE_NOW,
    options.refreshRunId,
    options.error,
  );
  const after = await dumpJobState(driver);
  assertZeroJobMutation(before, after);

  assert.equal(result.status, "quarantined");
  assert.equal(result.quarantineReason, options.expectedReason);
  assert.equal(result.error, options.error.message.slice(0, 500));
  assert.equal(result.snapshotId, `${options.refreshRunId}:${options.source.id}`);
  assert.deepEqual(
    [result.observed, result.verified, result.opened, result.closed],
    [0, 0, 0, 0],
  );

  const [snapshot] = await snapshotRows(driver, options.refreshRunId);
  assert.deepEqual(snapshot, {
    id: `${options.refreshRunId}:${options.source.id}`,
    run_id: options.refreshRunId,
    source_id: options.source.id,
    provider: options.source.provider,
    captured_at: QUARANTINE_NOW,
    parser_version: "1.0",
    status: "quarantined",
    existing_open_count: seededOpen,
    observed_open_count: 0,
    missing_count: seededOpen,
    missing_ratio_bps: seededOpen ? 10_000 : 0,
    fingerprint: snapshotFingerprint([]),
    quarantine_reason: options.expectedReason,
    board_id: options.source.boardId,
  });

  const board = await boardSourceRow(driver, options.source.id);
  assert.equal(board.last_error, options.error.message.slice(0, 500));
  assert.equal(board.discovery_status, "quarantined");
  assert.equal(board.quarantine_snapshot_id, `${options.refreshRunId}:${options.source.id}`);
  assert.equal(board.quarantine_application_id, null);
  assert.equal(Number(board.consecutive_failures), 1);
  assert.equal(board.last_successful_at, seededOpen ? SEED_NOW : null);
  assert.equal(board.last_attempted_at, QUARANTINE_NOW);
}

test("personio strict-XML failures quarantine with zero job mutation", async (t) => {
  const vectors: Array<[string, string]> = [
    ["malformed XML (unclosed element)", "<workzag-jobs><position><id>1"],
    ["unexpected root element", "<jobs><position/></jobs>"],
    [
      "duplicate position id",
      `<workzag-jobs><position><id>7</id><name>A</name><jobDescriptions><jobDescription>` +
        `<name>Role</name><value>Body</value></jobDescription></jobDescriptions></position>` +
        `<position><id>7</id><name>B</name><jobDescriptions><jobDescription>` +
        `<name>Role</name><value>Body</value></jobDescription></jobDescriptions></position>` +
        `</workzag-jobs>`,
    ],
  ];
  let index = 0;
  for (const [name, xml] of vectors) {
    await t.test(name, async () => {
      index += 1;
      // One board per vector: `board_sources` is unique on (provider, board_id).
      const boardId = `acme-${index}.jobs.personio.com`;
      const error = await adapterFailure("personio", boardId, xml, "application/xml");
      assert.match(error.message, /personio board .* returned an incomplete payload/);
      await assertUnsafeQuarantine({
        source: {
          id: `personio:${boardId}`,
          boardId,
          provider: "personio",
          employer: "Personio Vector Employer",
        },
        refreshRunId: `run-personio-${index}`,
        error,
        expectedReason: "incomplete_payload",
      });
    });
  }
});

test("smartrecruiters list-gate failures quarantine with zero job mutation", async (t) => {
  const baseItem = {
    id: "sr-vec-1",
    name: "Clinical Nurse",
    active: true,
    visibility: "PUBLIC",
    postingUrl: "https://jobs.smartrecruiters.com/acme/sr-vec-1",
    applyUrl: "https://jobs.smartrecruiters.com/acme/sr-vec-1/apply",
    jobAd: { sections: { jobDescription: { text: "Lead the nursing unit." } } },
  };
  const without = (field: string) => {
    const copy: Record<string, unknown> = { ...baseItem };
    delete copy[field];
    return copy;
  };
  const vectors: Array<[string, unknown]> = [
    ["record missing id", [{ ...without("id") }]],
    ["record active:false", [{ ...baseItem, active: false }]],
    ["record active truthy-non-true", [{ ...baseItem, active: "yes" }]],
    ["record visibility PRIVATE", [{ ...baseItem, visibility: "PRIVATE" }]],
    ["record visibility missing", [without("visibility")]],
    ["record http postingUrl", [{ ...baseItem, postingUrl: "http://jobs.smartrecruiters.com/acme/sr-vec-1" }]],
    ["record http applyUrl", [{ ...baseItem, applyUrl: "http://jobs.smartrecruiters.com/acme/sr-vec-1/apply" }]],
    [
      "empty jobDescription text",
      [{ ...baseItem, jobAd: { sections: { jobDescription: { text: "" } } } }],
    ],
    ["non-array payload", { totalFound: 0 }],
  ];
  let index = 0;
  for (const [name, payload] of vectors) {
    await t.test(name, async () => {
      index += 1;
      // One board per vector: `board_sources` is unique on (provider, board_id).
      const boardId = `acme${index}`;
      assert.equal(
        isCompleteProviderPayload("smartrecruiters", payload),
        false,
        `the ported gate must reject the "${name}" vector`,
      );
      await assertUnsafeQuarantine({
        source: {
          id: `smartrecruiters:${boardId}`,
          boardId,
          provider: "smartrecruiters",
          employer: "SmartRecruiters Vector Employer",
        },
        refreshRunId: `run-sr-${index}`,
        error: incompletePayloadError("smartrecruiters", boardId),
        expectedReason: "incomplete_payload",
      });
    });
  }

  await t.test("paged adapter failure on the real fetch path", async () => {
    const boardId = "acmepaged";
    const paging = JSON.stringify({
      offset: 0,
      limit: 100,
      totalFound: 1,
      content: [{ ...without("id"), name: "Clinical Nurse" }],
    });
    const error = await adapterFailure("smartrecruiters", boardId, paging);
    assert.match(error.message, /smartrecruiters board acmepaged returned an incomplete payload/);
    await assertUnsafeQuarantine({
      source: {
        id: `smartrecruiters:${boardId}`,
        boardId,
        provider: "smartrecruiters",
        employer: "SmartRecruiters Vector Employer",
      },
      refreshRunId: "run-sr-paged",
      error,
      expectedReason: "incomplete_payload",
    });
  });
});

test("workable strict gate failures quarantine with zero job mutation", async (t) => {
  const baseRecord: Record<string, unknown> = {
    shortcode: "WK1",
    id: "wk-id-1",
    title: "Retail Associate",
    state: "published",
    url: "https://apply.workable.com/acme/j/WK1/",
    application_url: "https://apply.workable.com/acme/j/WK1/apply/",
    published_on: "2026-08-05",
    description: "<p>Front of store, customer service.</p>",
    location: {
      city: "Miami",
      region: "FL",
      country: "United States",
      countryCode: "US",
      location_str: "Miami, FL, United States",
    },
    remote: false,
    telecommuting: false,
    department: "Retail",
    employment_type: "Full-time",
  };
  const without = (field: string) => {
    const copy: Record<string, unknown> = { ...baseRecord };
    delete copy[field];
    return copy;
  };
  const vectors: Array<[string, Record<string, unknown>]> = [
    ["url id segment mismatch", { ...baseRecord, url: "https://apply.workable.com/acme/j/WK9/" }],
    ["url http scheme", { ...baseRecord, url: "http://apply.workable.com/acme/j/WK1/" }],
    ["url foreign host", { ...baseRecord, url: "https://example.test/acme/j/WK1/" }],
    ["application_url without /apply", { ...baseRecord, application_url: "https://apply.workable.com/acme/j/WK1/" }],
    ["dead state closed", { ...baseRecord, state: "closed" }],
    ["dead state archived", { ...baseRecord, state: "archived" }],
    ["missing shortcode and id", { ...without("shortcode"), id: "" }],
    ["missing title", { ...baseRecord, title: "" }],
    ["missing published_on and created_at", without("published_on")],
    ["empty description", { ...baseRecord, description: "" }],
    [
      // Verbatim quirk: `workableLocations` ends with `add(job)`, whose label
      // falls back to `job.state`, so a record with a non-empty state always
      // yields one location. Clearing `state` is what makes the location leg
      // of the gate genuinely fire (see the contract note in the handoff).
      "no location, no state, and no remote flags",
      { ...baseRecord, state: "", location: {}, remote: false, telecommuting: false },
    ],
  ];
  let index = 0;
  for (const [name, record] of vectors) {
    await t.test(name, async () => {
      index += 1;
      // One board per vector: `board_sources` is unique on (provider, board_id).
      const boardId = `acme-workable-${index}`;
      assert.equal(
        isCompleteProviderPayload("workable", { jobs: [record] }),
        false,
        `the ported gate must reject the "${name}" vector`,
      );
      const error = await adapterFailure("workable", boardId, JSON.stringify({ jobs: [record] }));
      assert.match(error.message, /workable board acme-workable-\d+ returned an incomplete payload/);
      await assertUnsafeQuarantine({
        source: {
          id: `workable:${boardId}`,
          boardId,
          provider: "workable",
          employer: "Workable Vector Employer",
        },
        refreshRunId: `run-workable-${index}`,
        error,
        expectedReason: "incomplete_payload",
      });
    });
  }

  await t.test("conflicting duplicate identities are an incomplete payload", async () => {
    const boardId = "acme-workable-conflict";
    const conflicting = { ...baseRecord, title: "Retail Associate (relocated)" };
    const error = await adapterFailure(
      "workable",
      boardId,
      JSON.stringify({ jobs: [baseRecord, conflicting] }),
    );
    assert.match(error.message, /workable board acme-workable-conflict returned an incomplete payload/);
    await assertUnsafeQuarantine({
      source: {
        id: `workable:${boardId}`,
        boardId,
        provider: "workable",
        employer: "Workable Vector Employer",
      },
      refreshRunId: "run-workable-conflict",
      error,
      expectedReason: "incomplete_payload",
    });
  });
});

test("generic dedupe conflicts quarantine with the exact message; identical duplicates collapse", async () => {
  const boardId = "dedupe-conflict-board";
  const base = normalizedJob("job-conflict-1");
  const conflicting = { ...base, title: "Conflicting title" };
  let conflictError: Error | null = null;
  assert.throws(
    () => dedupeNormalizedJobs([base, conflicting]),
    (error: unknown) => {
      conflictError = error as Error;
      assert.equal(
        (error as Error).message,
        "Incomplete payload: conflicting duplicate external id job-conflict-1.",
      );
      return true;
    },
  );
  await assertUnsafeQuarantine({
    source: {
      id: `ashby:${boardId}`,
      boardId,
      provider: "ashby",
      employer: "Dedupe Conflict Employer",
    },
    refreshRunId: "run-dedupe-conflict",
    error: conflictError ?? new Error("unreachable"),
    expectedReason: "incomplete_payload",
  });

  // Identical duplicates are NOT an error: first wins, exactly one row each.
  const identical = dedupeNormalizedJobs([base, { ...base }]);
  assert.equal(identical.length, 1);
  const softSource = {
    id: `ashby:${boardId}-soft`,
    boardId: `${boardId}-soft`,
    provider: "ashby" as const,
    employer: "Dedupe Soft Employer",
  };
  await seedBoardSource(driver, softSource);
  const result = await persistCanonicalSource(
    driver,
    softSource,
    identical,
    QUARANTINE_NOW,
    "run-dedupe-soft",
  );
  assert.equal(result.status, "success");
  assert.equal(result.opened, 1);
  const rows = await driver.query<{ count: number }>(
    "SELECT COUNT(*) AS count FROM jobs WHERE source_id=?",
    [softSource.id],
  );
  assert.equal(Number(rows[0].count), 1);
  const observations = await driver.query<{ count: number }>(
    "SELECT COUNT(*) AS count FROM job_observations WHERE source_id=?",
    [softSource.id],
  );
  assert.equal(Number(observations[0].count), 1);
});

test("parser errors quarantine with parser_error receipts", async (t) => {
  await t.test("truncated JSON payload (SyntaxError from the real adapter)", async () => {
    const error = await adapterFailure("ashby", "parser-board", '{"jobs":[{"id":"truncated"');
    assert.ok(error instanceof SyntaxError, `expected a SyntaxError, saw ${error.name}`);
    await assertUnsafeQuarantine({
      source: {
        id: "ashby:parser-board",
        boardId: "parser-board",
        provider: "ashby",
        employer: "Parser Error Employer",
      },
      refreshRunId: "run-parser-json",
      error,
      expectedReason: "parser_error",
    });
  });

  await t.test("truncated XML payload keeps the ported incomplete-payload classification", async () => {
    // Verbatim port behavior: every personio XML failure is wrapped by the ported
    // parser in its own `personio returned an incomplete payload: …` message, and
    // `unsafeSnapshotReason` classifies `/incomplete payload/i` before the parser
    // regex. The XML leg therefore lands in `incomplete_payload`, not
    // `parser_error` (recorded in the feature handoff).
    let xmlError: Error | null = null;
    try {
      parsePersonioPositions("<workzag-jobs><position><id>1");
    } catch (error) {
      xmlError = error as Error;
    }
    assert.ok(xmlError, "the ported XML parser must refuse a truncated document");
    assert.match(xmlError.message, /personio returned an incomplete payload/);
    const adapterError = await adapterFailure(
      "personio",
      "acme.jobs.personio.com",
      "<workzag-jobs><position><id>1",
      "application/xml",
    );
    assert.match(adapterError.message, /personio board .* returned an incomplete payload/);
    await assertUnsafeQuarantine({
      source: {
        id: "personio:acme.jobs.personio.com#parser",
        boardId: "acme.jobs.personio.com",
        provider: "personio",
        employer: "Parser Error Employer",
      },
      refreshRunId: "run-parser-xml",
      error: adapterError,
      expectedReason: "incomplete_payload",
    });
  });
});

test("the zero-mutation harness itself fails on a mutating run (positive control)", async () => {
  const source = {
    id: "ashby:control-board",
    boardId: "control-board",
    provider: "ashby" as const,
    employer: "Positive Control Employer",
  };
  await seedBoardSource(driver, source);
  const before = await dumpJobState(driver);
  await persistCanonicalSource(
    driver,
    source,
    [normalizedJob("control-1")],
    QUARANTINE_NOW,
    "run-control-000001",
  );
  const after = await dumpJobState(driver);
  assert.throws(() => assertZeroJobMutation(before, after), /jobs rows changed/);
  assert.throws(() => assertZeroJobMutation(after, before), /jobs rows changed/);
});

test("quarantine receipts stay truthful for a source with zero open jobs", async () => {
  await assertUnsafeQuarantine({
    source: {
      id: "ashby:empty-receipt-board",
      boardId: "empty-receipt-board",
      provider: "ashby",
      employer: "Empty Receipt Employer",
    },
    refreshRunId: "run-empty-receipt",
    error: incompletePayloadError("ashby", "empty-receipt-board"),
    expectedReason: "incomplete_payload",
    seededOpen: 0,
  });
  const [snapshot] = await snapshotRows(driver, "run-empty-receipt");
  assert.equal(snapshot.existing_open_count, 0);
  assert.equal(snapshot.missing_count, 0);
  assert.equal(snapshot.missing_ratio_bps, 0);
});

test("no vector touched the network: every fetch went through the injected stub", () => {
  assert.deepEqual(jail.calls, [], "an outbound fetch escaped the stub fetcher");
});
