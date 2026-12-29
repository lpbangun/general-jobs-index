import assert from "node:assert/strict";

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadForbiddenHosts, installFetchThrower, requestUrl, type FetchInput } from "./helpers/fetch-jail";
import {
  runStagedFeedCollection,
  runStagedFeedCollectionCli,
  type StagedFeedCollectionOptions,
} from "../src/discovery/staged-feed-collection";
import type { ManifestBoard } from "../src/ingest/manifest";

const manifestPath = fileURLToPath(new URL("../manifest/boards.json", import.meta.url));
const receiptsDirectory = fileURLToPath(new URL("../manifest/receipts/", import.meta.url));
const repositoryManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ManifestBoard[];
const ashbyBoard = repositoryManifest.find((board) =>
  board.review_status === "approved" && board.provider === "ashby" &&
  board.permission?.access_mode === "public_page"
)!;
const smartRecruitersBoard = repositoryManifest.find((board) =>
  board.provider === "smartrecruiters" &&
  board.permission?.access_mode === "public_page"
)!;
const jsonResponse = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const robotsResponse = (body = "User-agent: *\nAllow: /\n") =>
  new Response(body, { headers: { "content-type": "text/plain" } });

function temporaryDirectory() {
  return mkdtempSync(join(tmpdir(), "gji-staged-collection-"));
}

function timeHarness() {
  const start = Date.parse("2026-10-07T21:00:00.000Z");
  let elapsed = 0;
  return {
    clock: () => new Date(start + elapsed),
    monotonicNow: () => elapsed,
    sleep: async (milliseconds: number) => { elapsed += milliseconds; },
    elapsed: () => elapsed,
  };
}

function cloneBoard(board: ManifestBoard, changes: Partial<ManifestBoard> = {}): ManifestBoard {
  return {
    ...board,
    permission: { ...board.permission },
    rate_limit: { ...board.rate_limit },
    discovery: board.discovery ? { ...board.discovery } : undefined,
    ...changes,
  };
}

function siblingAshbyBoard(boardId: string, employer = boardId) {
  const board = cloneBoard(ashbyBoard, {
    employer,
    domain: `${boardId}.example.org`,
    careers_url: `https://jobs.ashbyhq.com/${boardId}`,
    board_id: boardId,
    permission: {
      ...ashbyBoard.permission,
      robots_url: "https://jobs.ashbyhq.com/robots.txt",
    },
    discovery: {
      kind: "manual",
      evidence_url: `https://jobs.ashbyhq.com/${boardId}`,
      source_id: "staged-feed-test",
    },
    redistribution: "metadata_only",
  });
  return board;
}

function pendingBoard() {
  return cloneBoard(ashbyBoard, {
    employer: "Pending Feed Example",
    domain: "pending-feed.example.org",
    careers_url: "https://pending-feed.example.org/careers",
    provider: null,
    board_id: null,
    review_status: "pending",
    permission: {
      access_mode: null,
      robots_url: null,
      terms_url: null,
      reviewed_by: null,
      reviewed_at: null,
    },
    discovery: {
      kind: "manual",
      evidence_url: "https://pending-feed.example.org/careers/openings",
      source_id: "staged-feed-test",
    },
  });
}

function retiredBoard() {
  return cloneBoard(ashbyBoard, {
    employer: "Retired Feed Example",
    domain: "retired-feed.example.org",
    careers_url: "https://jobs.ashbyhq.com/retired-feed-example",
    board_id: "retired-feed-example",
    review_status: "retired",
    discovery: {
      kind: "manual",
      evidence_url: "https://jobs.ashbyhq.com/retired-feed-example",
      source_id: "staged-feed-test",
    },
  });
}

function ashbyJobs(count: number) {
  return {
    jobs: Array.from({ length: count }, (_, index) => {
      const n = index + 1;
      const nonUs = n === count;
      return {
        id: `staged-${n}`,
        title: `Operations role ${n}`,
        location: nonUs ? "Berlin, Germany" : n === 1 ? "Remote (US)" : "Remote",
        isRemote: !nonUs,
        workplaceType: nonUs ? "On-site" : "Remote",
        jobUrl: `https://jobs.ashbyhq.com/${ashbyBoard.board_id}/staged-${n}`,
        descriptionPlain: `Private description sentinel ${n}`,
        isListed: true,
      };
    }),
  };
}

function commonOptions(
  root: string,
  manifestSnapshot: unknown,
  fetcher: typeof fetch,
  additions: Partial<StagedFeedCollectionOptions> = {}
): StagedFeedCollectionOptions {
  const time = timeHarness();
  return {
    manifestSnapshot,
    outputDirectory: join(root, "evidence"),
    runKey: "unit-run",
    deadlineMs: 120_000,
    maxRequests: 30,
    maxResponseBytes: 2 * 1024 * 1024,
    maxTotalBytes: 16 * 1024 * 1024,
    requestTimeoutMs: 10_000,
    receiptsDirectory,
    fetcher,
    clock: time.clock,
    monotonicNow: time.monotonicNow,
    sleep: time.sleep,
    ...additions,
  };
}

test("numeric Greenhouse IDs preserve raw identity, US joins and duplicate accounting", async () => {
  const root = temporaryDirectory();
  try {
    const board = repositoryManifest.find((entry) => entry.provider === "greenhouse" && entry.review_status === "approved" && entry.permission?.access_mode === "public_page")!;
    assert.ok(board);
    const row = { id: 12345, title: "Operations lead", location: { name: "Remote (US)" }, absolute_url: `https://job-boards.greenhouse.io/${board.board_id}/jobs/12345`, content: "Fixture description" };
    const stub = responseFetcher((url) => url.endsWith("/robots.txt") ? robotsResponse() : jsonResponse({ jobs: [row, row], meta: { total: 2 } }));
    const result = await runStagedFeedCollection(commonOptions(root, [board], stub.fetcher));
    const raw = lines(join(result.runDirectory, "RAW-INVENTORY.jsonl"));
    assert.equal(raw[0].externalId, "12345");
    assert.equal(result.summary.jobs.confirmedUs, 1);
    assert.equal(result.summary.jobs.unknown, 0);
    assert.equal(boardReceipt(result.runDirectory, 0).duplicateSourceIds, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function lines(path: string) {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function boardReceipt(runDirectory: string, index: number) {
  return JSON.parse(readFileSync(join(runDirectory, "boards", `${String(index + 1).padStart(4, "0")}.json`), "utf8")) as Record<string, unknown>;
}

function responseFetcher(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  time = timeHarness()
) {
  const calls: Array<{ url: string; at: number; init?: RequestInit }> = [];
  const fetcher = (async (input: FetchInput, init?: RequestInit) => {
    const url = requestUrl(input);
    calls.push({ url, at: time.monotonicNow(), init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetcher, calls, time };
}

test("collects an entire feed beyond 25 jobs, records raw versus strict geography, and writes metadata only", async () => {
  const root = temporaryDirectory();
  try {
    const board = cloneBoard(ashbyBoard, { redistribution: "metadata_only" });
    const payload = ashbyJobs(31);
    const stub = responseFetcher((url) => url.endsWith("/robots.txt")
      ? robotsResponse()
      : url === `https://api.ashbyhq.com/posting-api/job-board/${board.board_id}`
        ? jsonResponse(payload)
        : new Response("unexpected request", { status: 404 }));
    const snapshot = [board];
    const before = JSON.stringify(snapshot);
    const result = await runStagedFeedCollection(commonOptions(root, snapshot, stub.fetcher));
    const jobs = lines(join(result.runDirectory, "JOBS.jsonl"));
    const rawRows = lines(join(result.runDirectory, "RAW-INVENTORY.jsonl"));

    assert.equal(snapshot.length, 1);
    assert.equal(JSON.stringify(snapshot), before, "the collector mutated its manifest snapshot");
    assert.equal(result.summary.status, "complete");
    assert.equal(result.summary.oldRegistryCohort.completeBoards, 1);
    assert.equal(result.summary.oldRegistryCohort.completeNormalizedJobs, 30);
    assert.equal(result.summary.oldRegistryCohort.observedRawSourceRows, 31);
    assert.equal(result.summary.rawSourceRows.confirmed_us, 1);
    assert.equal(result.summary.rawSourceRows.unknown, 29);
    assert.equal(result.summary.rawSourceRows.excluded_non_us, 1);
    assert.equal(result.summary.jobs.heldUnknowns, 29);
    assert.equal(jobs.length, 30, "the complete feed was truncated");
    assert.equal(rawRows.length, 31, "raw inventory identities were inferred only from normalized jobs");
    assert.equal(jobs[0].observedAt, "2026-10-07T21:00:00.000Z");
    assert.equal(jobs[0].permissionStatus, "public_page");
    assert.equal(jobs[0].redistribution, "metadata_only");
    assert.equal(jobs[0].publicationAdmitted, false);
    assert.equal("description" in jobs[0], false);
    assert.equal("summary" in jobs[0], false);
    assert.equal(readFileSync(join(result.runDirectory, "JOBS.jsonl"), "utf8").includes("Private description sentinel"), false);
    assert.equal(stub.calls.length, 2);
    assert.deepEqual(result.summary.novelUnapprovedCohort, {
      candidateFeeds: null,
      collectedBoards: 0,
      collectedJobs: 0,
      evidenceProvided: false,
      interpretation: "No novel-feed candidate inventory was supplied; null means not measured, not zero net-new sources.",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("records approved, pending, and retired gates without fetching unapproved boards", async () => {
  const root = temporaryDirectory();
  try {
    const receipts = join(root, "retirement-receipts");
    mkdirSync(receipts);
    const retired = retiredBoard();
    writeFileSync(join(receipts, "retire-retired-feed-example-20261001.md"),
      "Retired Feed Example retired-feed-example decision reviewed by test reviewer on 2026-10-01; evidence checked.\n");
    const pending = pendingBoard();
    const approved = siblingAshbyBoard("approved-feed-example", "Approved Feed Example");
    const endpoint = `https://api.ashbyhq.com/posting-api/job-board/${approved.board_id}`;
    const stub = responseFetcher((url) => url.endsWith("/robots.txt")
      ? robotsResponse()
      : url === endpoint ? jsonResponse({ jobs: [] }) : new Response("unexpected", { status: 404 }));
    const result = await runStagedFeedCollection(commonOptions(root, [approved, pending, retired], stub.fetcher, {
      receiptsDirectory: receipts,
    }));

    assert.equal(result.summary.boards.requested, 1);
    assert.equal(result.summary.boards.successful, 1);
    assert.equal(result.summary.boards.skipped, 2);
    assert.equal(stub.calls.length, 2);
    assert.equal(boardReceipt(result.runDirectory, 0).status, "complete");
    assert.equal(boardReceipt(result.runDirectory, 1).status, "skipped");
    assert.equal(boardReceipt(result.runDirectory, 2).status, "skipped");
    assert.equal(boardReceipt(result.runDirectory, 1).reason, "not_approved");
    assert.equal(boardReceipt(result.runDirectory, 2).reason, "not_approved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("complete manifest validation rejects before output or any network request", async () => {
  const root = temporaryDirectory();
  try {
    const invalid = cloneBoard(ashbyBoard, {
      permission: { ...ashbyBoard.permission, robots_url: null },
    });
    const stub = responseFetcher(() => robotsResponse());
    const output = join(root, "not-created");
    await assert.rejects(runStagedFeedCollection(commonOptions(root, [invalid], stub.fetcher, {
      outputDirectory: output,
    })), /Complete manifest validation failed before collection/);
    assert.equal(stub.calls.length, 0);
    assert.equal(exists(output), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function exists(path: string) {
  try { readFileSync(path); return true; } catch { return false; }
}

test("partial payloads and request errors never produce complete boards or job rows", async () => {
  const root = temporaryDirectory();
  try {
    const board = siblingAshbyBoard("partial-feed-example");
    const endpoint = `https://api.ashbyhq.com/posting-api/job-board/${board.board_id}`;
    const incomplete = responseFetcher((url) => url.endsWith("/robots.txt")
      ? robotsResponse()
      : url === endpoint ? jsonResponse({ jobs: [{ id: "raw-only", jobUrl: "https://jobs.ashbyhq.com/partial/raw-only" }] })
        : new Response("unexpected", { status: 404 }));
    const partial = await runStagedFeedCollection(commonOptions(root, [board], incomplete.fetcher));
    assert.equal(partial.summary.boards.partial, 1);
    assert.equal(boardReceipt(partial.runDirectory, 0).complete, false);
    assert.equal(lines(join(partial.runDirectory, "RAW-INVENTORY.jsonl")).length, 1);
    assert.equal(lines(join(partial.runDirectory, "JOBS.jsonl")).length, 0);

    const secondRoot = join(root, "fetch-error");
    const failing = responseFetcher((url) => {
      if (url.endsWith("/robots.txt")) return robotsResponse();
      throw new Error(`offline fixture failure for ${url}`);
    });
    const failed = await runStagedFeedCollection(commonOptions(secondRoot, [board], failing.fetcher, { runKey: "fetch-error" }));
    assert.equal(failed.summary.boards.partial, 1);
    assert.equal(boardReceipt(failed.runDirectory, 0).complete, false);
    assert.equal(lines(join(failed.runDirectory, "JOBS.jsonl")).length, 0);
    assert.equal(failed.summary.requests.httpRequests, 2);
    assert.equal(failed.summary.requests.failedRequests, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("request cap during a feed records partial and does not call past the cap", async () => {
  const root = temporaryDirectory();
  try {
    const board = siblingAshbyBoard("request-cap-example");
    const stub = responseFetcher((url) => url.endsWith("/robots.txt") ? robotsResponse() : jsonResponse({ jobs: [] }));
    const result = await runStagedFeedCollection(commonOptions(root, [board], stub.fetcher, { maxRequests: 1 }));
    assert.equal(stub.calls.length, 1);
    assert.equal(result.summary.requests.httpRequests, 1);
    assert.equal(result.summary.boards.partial, 1);
    assert.equal(boardReceipt(result.runDirectory, 0).status, "partial");
    assert.equal(boardReceipt(result.runDirectory, 0).reason, "request_budget_exhausted");
    assert.equal(boardReceipt(result.runDirectory, 0).complete, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function smartListItem(boardId: string, index: number, country: string) {
  const id = `posting-${index}`;
  const uuid = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return {
    id,
    uuid,
    name: `Listing ${index}`,
    company: { identifier: boardId },
    releasedDate: "2026-10-01T00:00:00.000Z",
    location: { city: country === "us" ? "Seattle" : "Lisbon", region: country === "us" ? "WA" : "", country, fullLocation: country === "us" ? "Seattle, WA, United States" : "Lisbon, Portugal" },
    visibility: "PUBLIC",
    ref: `https://api.smartrecruiters.com/v1/companies/${boardId}/postings/${id}`,
  };
}

function smartPage(boardId: string, offset: number, total: number, count: number, country: string) {
  return {
    offset,
    limit: 100,
    totalFound: total,
    content: Array.from({ length: count }, (_, index) => smartListItem(boardId, offset + index + 1, country)),
  };
}

test("SmartRecruiters pagination and detail budgets leave raw identities but no complete/job rows", async () => {
  const root = temporaryDirectory();
  try {
    // The real boards are retired; the pagination code is still covered with an approved copy.
    const board = cloneBoard(smartRecruitersBoard, { review_status: "approved" });
    const listPath = `/v1/companies/${board.board_id}/postings`;
    const paginationStub = responseFetcher((url) => {
      if (url.endsWith("/robots.txt")) return robotsResponse();
      const parsed = new URL(url);
      if (parsed.pathname === listPath && parsed.searchParams.get("offset") === "0") {
        return jsonResponse(smartPage(board.board_id!, 0, 101, 100, "pt"));
      }
      if (parsed.pathname === listPath && parsed.searchParams.get("offset") === "100") {
        return jsonResponse(smartPage(board.board_id!, 100, 101, 1, "pt"));
      }
      return new Response("unexpected request", { status: 404 });
    });
    const pagination = await runStagedFeedCollection(commonOptions(root, [board], paginationStub.fetcher, {
      runKey: "smart-pagination",
      maxRequests: 2,
    }));
    assert.equal(pagination.summary.requests.httpRequests, 2);
    assert.equal(pagination.summary.rawSourceRows.total, 100);
    assert.equal(pagination.summary.boards.partial, 1);
    assert.equal(boardReceipt(pagination.runDirectory, 0).complete, false);
    assert.equal(lines(join(pagination.runDirectory, "JOBS.jsonl")).length, 0);
    assert.equal(lines(join(pagination.runDirectory, "RAW-INVENTORY.jsonl")).length, 100);

    const detailStub = responseFetcher((url) => {
      if (url.endsWith("/robots.txt")) return robotsResponse();
      const parsed = new URL(url);
      if (parsed.pathname === listPath) return jsonResponse(smartPage(board.board_id!, 0, 1, 1, "us"));
      return new Response("unexpected request", { status: 404 });
    });
    const detail = await runStagedFeedCollection(commonOptions(root, [board], detailStub.fetcher, {
      runKey: "smart-detail",
      maxRequests: 2,
    }));
    assert.equal(detail.summary.requests.httpRequests, 2);
    assert.equal(detail.summary.rawSourceRows.confirmed_us, 1);
    assert.equal(detail.summary.boards.partial, 1);
    assert.equal(boardReceipt(detail.runDirectory, 0).complete, false);
    assert.equal(lines(join(detail.runDirectory, "JOBS.jsonl")).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host pacing is shared across boards and 429 Retry-After blocks the host without retry", async () => {
  const root = temporaryDirectory();
  try {
    const first = siblingAshbyBoard("paced-one-example");
    const second = siblingAshbyBoard("paced-two-example");
    const firstUrl = `https://api.ashbyhq.com/posting-api/job-board/${first.board_id}`;
    const secondUrl = `https://api.ashbyhq.com/posting-api/job-board/${second.board_id}`;
    const pacingTime = timeHarness();
    const stub = responseFetcher((url) => url.endsWith("/robots.txt")
      ? robotsResponse()
      : jsonResponse({ jobs: [] }), pacingTime);
    const paced = await runStagedFeedCollection(commonOptions(root, [first, second], stub.fetcher, {
      runKey: "paced",
      clock: pacingTime.clock,
      monotonicNow: pacingTime.monotonicNow,
      sleep: pacingTime.sleep,
    }));
    const apiCalls = stub.calls.filter((call) => call.url.startsWith("https://api.ashbyhq.com/"));
    assert.deepEqual(apiCalls.map((call) => call.url), [firstUrl, secondUrl]);
    assert.ok(apiCalls[1].at - apiCalls[0].at >= 2_000, "shared host requests were faster than 0.5 rps");
    assert.equal(paced.summary.boards.successful, 2);

    const rateRoot = join(root, "retry-after");
    const throttled = responseFetcher((url) => url.endsWith("/robots.txt")
      ? robotsResponse()
      : new Response("slow down", { status: 429, headers: { "retry-after": "30" } }));
    const after429 = await runStagedFeedCollection(commonOptions(rateRoot, [first, second], throttled.fetcher, { runKey: "retry-after" }));
    assert.equal(throttled.calls.filter((call) => call.url.startsWith("https://api.ashbyhq.com/")).length, 1);
    assert.equal(after429.summary.requests.httpRequests, 2);
    assert.deepEqual(after429.summary.retryAfterBlockedHosts, ["api.ashbyhq.com"]);
    assert.equal(after429.summary.boards.partial, 1);
    assert.equal(after429.summary.boards.skipped, 1);
    assert.equal(boardReceipt(after429.runDirectory, 0).retryAfterMs, 30_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unsafe, forbidden, disallowed, and redirecting robots URLs are held without following redirects", async () => {
  const root = temporaryDirectory();
  try {
    const forbidden = loadForbiddenHosts().hosts[0];
    const cases = [
      { key: "private", url: "https://127.0.0.1/robots.txt" },
      { key: "forbidden", url: `https://${forbidden}/robots.txt` },
    ];
    for (const item of cases) {
      const board = cloneBoard(ashbyBoard, { permission: { ...ashbyBoard.permission, robots_url: item.url } });
      const stub = responseFetcher(() => robotsResponse());
      const result = await runStagedFeedCollection(commonOptions(root, [board], stub.fetcher, { runKey: item.key }));
      assert.equal(stub.calls.length, 0);
      assert.equal(boardReceipt(result.runDirectory, 0).status, "failed");
    }

    const redirectBoard = cloneBoard(ashbyBoard);
    const redirect = responseFetcher((url) => url.endsWith("/robots.txt")
      ? new Response("", { status: 302, headers: { location: "https://unapproved.example/robots.txt" } })
      : jsonResponse({ jobs: [] }));
    const redirected = await runStagedFeedCollection(commonOptions(root, [redirectBoard], redirect.fetcher, { runKey: "redirect" }));
    assert.equal(redirect.calls.length, 1);
    assert.equal(redirect.calls[0].url, redirectBoard.permission?.robots_url);
    assert.equal(redirected.summary.requests.redirectsDenied, 1);
    assert.equal(redirected.summary.requests.httpRequests, 1);
    assert.equal(boardReceipt(redirected.runDirectory, 0).status, "failed");

    const disallowed = responseFetcher((url) => url.endsWith("/robots.txt")
      ? robotsResponse("User-agent: *\nDisallow: /posting-api/job-board/\n")
      : jsonResponse({ jobs: [] }));
    const held = await runStagedFeedCollection(commonOptions(root, [redirectBoard], disallowed.fetcher, { runKey: "robots-disallowed" }));
    assert.equal(disallowed.calls.length, 1);
    assert.equal(boardReceipt(held.runDirectory, 0).reason, "robots_policy_disallows_canonical_path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("duplicate source ids and URLs are counted separately from normalized rows", async () => {
  const root = temporaryDirectory();
  try {
    const board = siblingAshbyBoard("duplicate-feed-example");
    const repeated = {
      id: "duplicate-1",
      title: "Operations role",
      location: "Remote (US)",
      isRemote: true,
      jobUrl: "https://jobs.ashbyhq.com/duplicate-feed-example/repeated",
      isListed: true,
    };
    const payload = { jobs: [
      repeated,
      { ...repeated },
      { ...repeated, id: "duplicate-2" },
    ] };
    const stub = responseFetcher((url) => url.endsWith("/robots.txt") ? robotsResponse() : jsonResponse(payload));
    const result = await runStagedFeedCollection(commonOptions(root, [board], stub.fetcher));
    const receipt = boardReceipt(result.runDirectory, 0);
    assert.equal(receipt.rawSourceRowCount, 3);
    assert.equal(receipt.duplicateSourceIds, 1);
    assert.equal(receipt.duplicateSourceUrls, 2);
    assert.equal(receipt.normalizedJobCount, 2);
    assert.equal(lines(join(result.runDirectory, "JOBS.jsonl")).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unsafe caps, live fixtures, and run-key output collisions fail before collection", async () => {
  const root = temporaryDirectory();
  try {
    const board = siblingAshbyBoard("bounded-feed-example");
    const stub = responseFetcher(() => robotsResponse());
    await assert.rejects(runStagedFeedCollection(commonOptions(root, [board], stub.fetcher, { maxRequests: 201 })), /maxRequests/);
    await assert.rejects(runStagedFeedCollection(commonOptions(root, [board], stub.fetcher, { deadlineMs: 20 * 60 * 1000 + 1 })), /deadlineMs/);

    const fixtureBoard = cloneBoard(board, { fixture: { status: 404 } });
    await assert.rejects(runStagedFeedCollection(commonOptions(root, [fixtureBoard], stub.fetcher, { live: true })), /fixture declarations/);
    assert.equal(stub.calls.length, 0);

    const output = join(root, "collision-output");
    mkdirSync(join(output, "unit-run"), { recursive: true });
    await assert.rejects(runStagedFeedCollection(commonOptions(root, [board], stub.fetcher, { outputDirectory: output })), /resume is disabled/);
    assert.equal(stub.calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI is offline unless --live is explicit and validates a full manifest before any request", async () => {
  const root = temporaryDirectory();
  const jail = installFetchThrower();
  try {
    const snapshotPath = join(root, "manifest.json");
    writeFileSync(snapshotPath, `${JSON.stringify([ashbyBoard], null, 2)}\n`);
    const output: string[] = [];
    const errors: string[] = [];
    const dryCode = await runStagedFeedCollectionCli([
      "--manifest", snapshotPath,
      "--receipts", receiptsDirectory,
    ], {
      stdout: (value) => output.push(value),
      stderr: (value) => errors.push(value),
    });
    assert.equal(dryCode, 0, errors.join(""));
    assert.match(output.join(""), /network disabled/);
    assert.deepEqual(jail.calls, []);

    const liveCode = await runStagedFeedCollectionCli([
      "--live",
      "--manifest", snapshotPath,
      "--receipts", receiptsDirectory,
    ], {
      stdout: (value) => output.push(value),
      stderr: (value) => errors.push(value),
    });
    assert.equal(liveCode, 1);
    assert.match(errors.join(""), /requires both --output-dir and --run-key/);
    assert.deepEqual(jail.calls, []);
  } finally {
    jail.restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a supplied network fetcher cannot bypass explicit live mode", async () => {
  const root = temporaryDirectory();
  try {
    await assert.rejects(runStagedFeedCollection(commonOptions(root, [ashbyBoard], fetch)), /global network access requires live: true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
