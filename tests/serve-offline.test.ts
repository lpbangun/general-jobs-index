// The fetch-thrower jail: the read API answers every request from D1 with the
// global fetch replaced by a thrower — zero outbound requests (VAL-API-037,
// VAL-INV-010 runtime leg).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { installFetchThrower, type FetchJail } from "./helpers/fetch-jail";
import { createServeFixture, type SearchPage, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;
let jail: FetchJail;

before(async () => {
  fixture = await createServeFixture();
  jail = installFetchThrower();
});

after(async () => {
  jail.restore();
  await fixture.dispose();
});

test("serve offline: search served with fetch-thrower installed (0 throws)", async () => {
  const hit = await fixture.call("/api/v1/search?q=nurse");
  assert.equal(hit.status, 200);
  assert.ok(hit.json<SearchPage>().data.length >= 1);

  const browse = await fixture.call("/api/v1/search?status=all&limit=5");
  assert.equal(browse.status, 200);

  const rejected = await fixture.call("/api/v1/search?bogus=1");
  assert.equal(rejected.status, 400);

  const first = await fixture.call("/api/v1/search?q=nurse");
  const conditional = await fixture.call("/api/v1/search?q=nurse", {
    headers: { "if-none-match": first.headers.get("etag") as string },
  });
  assert.equal(conditional.status, 304);

  assert.deepEqual(jail.calls, [], `outbound requests attempted: ${jail.calls.join(", ")}`);
});

test("serve offline: job detail served with fetch-thrower installed (0 throws)", async () => {
  const search = await fixture.call("/api/v1/search?q=nurse&limit=1");
  const id = search.json<SearchPage>().data[0]!.id;
  const detail = await fixture.call(`/api/v1/jobs/${id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json<{ data: { id: string } }>().data.id, id);
  const missing = await fixture.call("/api/v1/jobs/does-not-exist-000");
  assert.equal(missing.status, 404);
  assert.deepEqual(jail.calls, [], `outbound requests attempted: ${jail.calls.join(", ")}`);
});

test("serve offline: change feed served with fetch-thrower installed (0 throws)", async () => {
  const first = await fixture.call("/api/v1/changes?limit=2");
  assert.equal(first.status, 200);
  const page = first.json<{ data: unknown[]; page: { next_cursor: string | null } }>();
  assert.ok(page.data.length >= 1);
  assert.ok(page.page.next_cursor);
  const second = await fixture.call(
    `/api/v1/changes?limit=2&cursor=${encodeURIComponent(page.page.next_cursor as string)}`,
  );
  assert.equal(second.status, 200);
  const malformed = await fixture.call("/api/v1/changes?cursor=v1.not-base64!");
  assert.equal(malformed.status, 400);
  const etag = first.headers.get("etag") as string;
  const conditional = await fixture.call("/api/v1/changes?limit=2", {
    headers: { "if-none-match": etag },
  });
  assert.equal(conditional.status, 304);
  assert.deepEqual(jail.calls, [], `outbound requests attempted: ${jail.calls.join(", ")}`);
});

test("serve offline: coverage served with fetch-thrower installed (0 throws)", async () => {
  const call = await fixture.call("/api/v1/coverage");
  assert.equal(call.status, 200);
  const payload = call.json<{ data: { distinct_boards: number; deployed_sha: string } }>().data;
  assert.ok(payload.distinct_boards >= 1);
  assert.match(payload.deployed_sha, /^[0-9a-f]{40}$/);
  const etag = call.headers.get("etag") as string;
  const conditional = await fixture.call("/api/v1/coverage", {
    headers: { "if-none-match": etag },
  });
  assert.equal(conditional.status, 304);
  assert.deepEqual(jail.calls, [], `outbound requests attempted: ${jail.calls.join(", ")}`);
});

test("serve offline: llms.txt served with fetch-thrower installed (0 throws)", async () => {
  const call = await fixture.call("/llms.txt");
  assert.equal(call.status, 200);
  assert.match(call.headers.get("content-type") as string, /^text\/plain/i);
  assert.ok(call.body.includes("# general-jobs-index"));
  const etag = call.headers.get("etag") as string;
  const conditional = await fixture.call("/llms.txt", { headers: { "if-none-match": etag } });
  assert.equal(conditional.status, 304);
  assert.deepEqual(jail.calls, [], `outbound requests attempted: ${jail.calls.join(", ")}`);
});
