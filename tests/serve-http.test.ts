// HTTP surface: the strict parameter allowlist, the strong ETag / conditional
// request contract and the method matrix — VAL-API-032…036 (plus the detail
// route's 404/400 behavior, which the search surface's id stability depends on).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

const UNKNOWN_PARAMS = [
  "sort",
  "order",
  "page",
  "offset",
  "per_page",
  "tags",
  "min_salary",
  "format",
  "callback",
  "include_description",
  "verbose",
  "api_key",
  "fields_bogus",
  "q2",
  "Q",
  "LIMIT_",
  "cursor2",
  "status[]",
];

test("VAL-API-032 every unknown query parameter is a 400, alone and appended", async () => {
  for (const param of UNKNOWN_PARAMS) {
    const alone = await fixture.call(`/api/v1/search?${param}=1`);
    assert.equal(alone.status, 400, `${param} alone`);
    assert.equal(alone.json<{ error: { code: string } }>().error.code, "unknown_parameter");
    const appended = await fixture.call(`/api/v1/search?q=nurse&${param}=1`);
    assert.equal(appended.status, 400, `${param} appended`);
  }
  // A repeated parameter is ambiguous, not silently ignored.
  const repeated = await fixture.call("/api/v1/search?q=nurse&q=welder");
  assert.equal(repeated.status, 400);
});

test("VAL-API-033 every 200 carries a strong per-representation ETag", async () => {
  const etags: string[] = [];
  for (const query of ["?q=nurse", "?q=zzzznonexistentterm9", "?q=nurse&fields=full"]) {
    const response = await fixture.call(`/api/v1/search${query}`);
    assert.equal(response.status, 200, query);
    const etag = response.headers.get("etag");
    assert.ok(etag, `missing etag for ${query}`);
    assert.match(etag, /^"[0-9a-f]{64}"$/, `weak or malformed etag for ${query}`);
    assert.ok(!etag.startsWith("W/"));
    etags.push(etag);
  }
  assert.notEqual(etags[0], etags[2], "compact and full share a validator");
});

test("VAL-API-034 If-None-Match round-trip answers 304 with an empty body", async () => {
  for (const query of ["?q=nurse", "?q=nurse&fields=full"]) {
    const first = await fixture.call(`/api/v1/search${query}`);
    const etag = first.headers.get("etag") as string;
    const second = await fixture.call(`/api/v1/search${query}`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(second.status, 304, query);
    assert.equal(second.body, "", query);
    assert.equal(second.headers.get("etag"), etag, query);
  }
});

test("VAL-API-035 foreign or mismatched validators answer 200 with a full body", async () => {
  const welder = await fixture.call("/api/v1/search?q=welder");
  const foreign = welder.headers.get("etag") as string;
  const mismatched = await fixture.call("/api/v1/search?q=nurse", {
    headers: { "if-none-match": foreign },
  });
  assert.equal(mismatched.status, 200);
  assert.ok(mismatched.json<{ data: unknown[] }>().data.length > 0);
  const bogus = await fixture.call("/api/v1/search?q=nurse", {
    headers: { "if-none-match": '"bogus"' },
  });
  assert.equal(bogus.status, 200);
  const compact = await fixture.call("/api/v1/search?q=nurse");
  const againstFull = await fixture.call("/api/v1/search?q=nurse&fields=full", {
    headers: { "if-none-match": compact.headers.get("etag") as string },
  });
  assert.equal(againstFull.status, 200);
});

test("VAL-API-036 GET and HEAD only; other methods answer 405", async () => {
  const get = await fixture.call("/api/v1/search?q=nurse");
  const head = await fixture.call("/api/v1/search?q=nurse", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers.get("etag"), get.headers.get("etag"));
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const response = await fixture.call("/api/v1/search?q=nurse", { method });
    assert.equal(response.status, 405, method);
    const body = response.json<Record<string, unknown>>();
    assert.ok(!("data" in body), `${method} returned a data envelope`);
    assert.equal((body.error as { code: string }).code, "method_not_allowed");
    assert.equal(response.headers.get("allow"), "GET, HEAD");
  }
});

test("unknown paths answer 404 with the error envelope", async () => {
  for (const path of ["/this-route-does-not-exist", "/api/v1/unknown", "/api/v1/jobs"]) {
    const response = await fixture.call(path);
    assert.equal(response.status, 404, path);
    const body = response.json<{ error: { code: string }; schema_version: string }>();
    assert.equal(body.error.code, "not_found");
    assert.equal(body.schema_version, "gji.v1");
  }
});

test("job detail: unknown and malformed ids answer 404, unknown params 400", async () => {
  for (const id of [
    "does-not-exist-000",
    "not%20a%20valid%20id%21%21",
    "..%2F..%2Fetc%2Fpasswd",
    "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
  ]) {
    const response = await fixture.call(`/api/v1/jobs/${id}`);
    assert.equal(response.status, 404, id);
    assert.equal(response.json<{ error: { code: string } }>().error.code, "not_found");
  }
  const known = await fixture.call("/api/v1/search?q=nurse&limit=1");
  const id = known.json<{ data: Array<{ id: string }> }>().data[0]!.id;
  for (const query of ["?foo=1", "?fields=full&bogus=x", "?fields=bogus"]) {
    const response = await fixture.call(`/api/v1/jobs/${id}${query}`);
    assert.equal(response.status, 400, query);
  }
  const full = await fixture.call(`/api/v1/jobs/${id}?fields=full`);
  assert.equal(full.status, 200);
  const compact = await fixture.call(`/api/v1/jobs/${id}`);
  assert.equal(compact.json<{ data: Record<string, unknown> }>().data.description, undefined);
  assert.ok(String(full.json<{ data: { description: string } }>().data.description).length > 0);
});
