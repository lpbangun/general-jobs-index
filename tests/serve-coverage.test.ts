// Coverage surface (`GET /api/v1/coverage`): every count compared with the same
// SQL the contract's `wrangler d1 execute` evidence runs — distinct boards from
// `board_sources` (decisions #16/#45), the review-status buckets, the sector and
// provider job groupings, the prove-or-retire states, the honest geography label
// and the deployed build identity — VAL-READ-024…031 + VAL-READ-040.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { registerBoardSource } from "../src/ingest/receipts";
import type { ManifestBoard } from "../src/ingest/manifest";
import { GEOGRAPHY_LABEL } from "../src/serve/coverage";
import {
  createServeFixture,
  FIXTURE_DEPLOYED_SHA,
  type SearchPage,
  type ServeFixture,
} from "./helpers/serve";

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
  // The registry rows the coverage surface aggregates (the same registration the
  // ingest runner performs for a manifest entry): the prove-or-retire cohort plus
  // one pending and one retired board, so the honest buckets are observable.
  const entries: ManifestBoard[] = [
    ...PROVE_OR_RETIRE_BOARDS.map((board) => ({
      employer: `Coverage ${board.board_id}`,
      domain: `${board.board_id}.test`,
      sector: "Healthcare",
      careers_url: `https://${board.board_id}.test/careers`,
      provider: board.provider,
      board_id: board.board_id,
      review_status: board.review_status,
    })),
    {
      employer: "Coverage Pending Co",
      domain: "coverage-pending.test",
      sector: "Retail",
      careers_url: "https://coverage-pending.test/careers",
      provider: "greenhouse",
      board_id: "coverage-pending",
      review_status: "pending",
    },
    {
      employer: "Coverage Retired Co",
      domain: "coverage-retired.test",
      sector: "Retail",
      careers_url: "https://coverage-retired.test/careers",
      provider: "greenhouse",
      board_id: "coverage-retired",
      review_status: "retired",
    },
  ];
  for (const entry of entries) {
    await registerBoardSource(fixture.driver, entry, "2026-09-20T12:30:00.000Z");
  }
  // A complete verified snapshot is what writes `last_successful_at`; the
  // lifecycle suite pins that write path, so this stands in for it.
  await fixture.driver.run("UPDATE board_sources SET last_successful_at = ? WHERE board_id = ?", [
    "2026-09-20T12:31:00.000Z",
    "rr-alpha",
  ]);
});

after(async () => {
  await fixture.dispose();
});

type CoveragePayload = {
  distinct_boards: number;
  boards_by_review_status: { approved: number; pending: number; retired: number };
  jobs_by_sector: Record<string, number>;
  jobs_by_provider: Record<string, number>;
  prove_or_retire: Array<{ board_id: string; provider: string; state: string }>;
  geography_label: string;
  deployed_sha: string | null;
};

type CoveragePage = {
  data: CoveragePayload;
  page: { next_cursor: string | null; total: number; generated_at: string };
  schema_version: string;
};

type ErrorBody = { error: { code: string; message: string }; schema_version: string };

/** Registry entries for the prove-or-retire leg (decision #38's 3 + 4). */
const PROVE_OR_RETIRE_BOARDS: Array<{ provider: "recruitee" | "smartrecruiters"; board_id: string; review_status: "approved" | "retired" }> = [
  { provider: "recruitee", board_id: "rr-alpha", review_status: "approved" },
  { provider: "recruitee", board_id: "rr-beta", review_status: "approved" },
  { provider: "recruitee", board_id: "rr-gamma", review_status: "retired" },
  { provider: "smartrecruiters", board_id: "sr-one", review_status: "approved" },
  { provider: "smartrecruiters", board_id: "sr-two", review_status: "approved" },
  { provider: "smartrecruiters", board_id: "sr-three", review_status: "approved" },
  { provider: "smartrecruiters", board_id: "sr-four", review_status: "approved" },
];

async function coverage(): Promise<CoveragePayload> {
  const call = await fixture.call("/api/v1/coverage");
  assert.equal(call.status, 200);
  return call.json<CoveragePage>().data;
}

test("VAL-READ-027 distinct_boards equals COUNT(DISTINCT board_id) FROM board_sources", async () => {
  const payload = await coverage();
  const [row] = await fixture.driver.query<{ n: number }>(
    "SELECT COUNT(DISTINCT board_id) AS n FROM board_sources",
  );
  assert.equal(Number.isInteger(payload.distinct_boards), true);
  assert.equal(payload.distinct_boards, Number(row?.n));
  assert.ok(payload.distinct_boards >= 20);
});

test("VAL-READ-026/029 boards_by_review_status covers the whole registry with honest buckets", async () => {
  const payload = await coverage();
  const groups = await fixture.driver.query<{ review_status: string; n: number }>(
    "SELECT review_status, COUNT(*) AS n FROM board_sources GROUP BY review_status",
  );
  const byStatus = new Map(groups.map((group) => [group.review_status, Number(group.n)]));
  assert.equal(payload.boards_by_review_status.approved, byStatus.get("approved") ?? 0);
  assert.equal(payload.boards_by_review_status.pending, byStatus.get("pending") ?? 0);
  assert.equal(payload.boards_by_review_status.retired, byStatus.get("retired") ?? 0);
  const [total] = await fixture.driver.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM board_sources",
  );
  const sum =
    payload.boards_by_review_status.approved +
    payload.boards_by_review_status.pending +
    payload.boards_by_review_status.retired;
  assert.equal(sum, Number(total?.n), "every registry entry belongs to exactly one bucket");
  // The seeded pending/retired entries are visible, never hidden to flatter the
  // numbers (VAL-READ-029): the two registry rows this suite seeds PLUS the two
  // non-approved entries of the fixture lifecycle the cycle registered
  // (acme-logistics pending, acme-retail retired) — every manifest entry is in
  // exactly one bucket, so the sum above is the whole manifest (the M2
  // registry-completeness rule, VAL-READ-026/028/029).
  assert.equal(payload.boards_by_review_status.pending, 2);
  assert.equal(payload.boards_by_review_status.retired, 3);
});

test("VAL-READ-024 jobs_by_sector equals the DB grouping over ALL rows", async () => {
  const payload = await coverage();
  const rows = await fixture.driver.query<{ key: string; n: number }>(
    "SELECT sector AS key, COUNT(*) AS n FROM jobs GROUP BY sector",
  );
  assert.deepEqual(
    payload.jobs_by_sector,
    Object.fromEntries(rows.map((row) => [row.key, Number(row.n)])),
  );
  assert.ok(Object.keys(payload.jobs_by_sector).length >= 5);
});

test("VAL-READ-025 jobs_by_provider equals the DB grouping over ALL rows", async () => {
  const payload = await coverage();
  const rows = await fixture.driver.query<{ key: string; n: number }>(
    "SELECT provider AS key, COUNT(*) AS n FROM jobs GROUP BY provider",
  );
  assert.deepEqual(
    payload.jobs_by_provider,
    Object.fromEntries(rows.map((row) => [row.key, Number(row.n)])),
  );
});

test("VAL-READ-040 coverage counts agree with search totals for the same filters", async () => {
  const payload = await coverage();
  const sector = Object.keys(payload.jobs_by_sector)[0] as string;
  const provider = Object.keys(payload.jobs_by_provider)[0] as string;
  const bySector = await fixture.call(
    `/api/v1/search?sector=${encodeURIComponent(sector)}&status=all&limit=1`,
  );
  const byProvider = await fixture.call(
    `/api/v1/search?provider=${encodeURIComponent(provider)}&status=all&limit=1`,
  );
  assert.equal(bySector.json<SearchPage>().page.total, payload.jobs_by_sector[sector]);
  assert.equal(byProvider.json<SearchPage>().page.total, payload.jobs_by_provider[provider]);
});

test("VAL-READ-028 prove_or_retire reports one explicit state per recruitee/smartrecruiters entry", async () => {
  const payload = await coverage();
  assert.equal(payload.prove_or_retire.length, PROVE_OR_RETIRE_BOARDS.length);
  for (const entry of payload.prove_or_retire) {
    assert.ok(
      ["proven", "retired", "pending"].includes(entry.state),
      `${entry.board_id} has an unknown state ${entry.state}`,
    );
    assert.ok(entry.provider === "recruitee" || entry.provider === "smartrecruiters");
  }
  const byBoard = new Map(payload.prove_or_retire.map((entry) => [entry.board_id, entry.state]));
  assert.equal(byBoard.get("rr-alpha"), "proven", "a verified snapshot proves the entry");
  assert.equal(byBoard.get("rr-gamma"), "retired", "the review verdict retires the entry");
  assert.equal(byBoard.get("sr-one"), "pending", "no verdict and no snapshot stays pending");
  // A later verdict is reflected without the entry ever disappearing.
  await fixture.driver.run("UPDATE board_sources SET review_status = 'retired' WHERE board_id = ?", [
    "sr-two",
  ]);
  const after = await coverage();
  const afterByBoard = new Map(after.prove_or_retire.map((entry) => [entry.board_id, entry.state]));
  assert.equal(afterByBoard.get("sr-two"), "retired");
  assert.equal(after.prove_or_retire.length, PROVE_OR_RETIRE_BOARDS.length);
});

test("VAL-READ-009 geography_label carries the exact honest dataset label", async () => {
  const payload = await coverage();
  assert.equal(payload.geography_label, GEOGRAPHY_LABEL);
  assert.equal(payload.geography_label, "US-eligible postings, including global/unspecified remote");
  assert.ok(!/remote-only|verified US work authorization/i.test(JSON.stringify(payload)));
});

test("coverage reports the deployed build identity, and null when the bundle has none", async () => {
  const payload = await coverage();
  assert.equal(payload.deployed_sha, FIXTURE_DEPLOYED_SHA);
  const globalScope = globalThis as unknown as Record<string, unknown>;
  const saved = globalScope.__DEPLOYED_SHA__;
  try {
    delete globalScope.__DEPLOYED_SHA__;
    assert.equal((await coverage()).deployed_sha, null, "a missing define must not be invented");
  } finally {
    globalScope.__DEPLOYED_SHA__ = saved;
  }
});

test("VAL-READ-030 unknown query parameters answer 400", async () => {
  for (const param of ["foo", "limit", "cursor", "sector", "fields", "board_id"]) {
    const call = await fixture.call(`/api/v1/coverage?${param}=1`);
    assert.equal(call.status, 400, param);
    const body = call.json<ErrorBody>();
    assert.equal(body.error.code, "unknown_parameter");
    assert.equal(body.schema_version, "gji.v1");
  }
  const repeated = await fixture.call("/api/v1/coverage?x=1&x=2");
  assert.equal(repeated.status, 400);
});

test("VAL-READ-031 ETag/304 round trip, HEAD headers and the 405 matrix", async () => {
  const first = await fixture.call("/api/v1/coverage");
  const etag = first.headers.get("etag") as string;
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const conditional = await fixture.call("/api/v1/coverage", {
    headers: { "if-none-match": etag },
  });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, "");
  assert.equal(conditional.headers.get("etag"), etag);

  const head = await fixture.call("/api/v1/coverage", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers.get("etag"), etag);

  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const call = await fixture.call("/api/v1/coverage", { method });
    assert.equal(call.status, 405, method);
    assert.equal(call.headers.get("allow"), "GET, HEAD");
  }
});
