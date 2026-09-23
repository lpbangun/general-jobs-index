import assert from "node:assert/strict";
import { test } from "node:test";
import {
  conditionalJsonResponse,
  conditionalResponse,
  requestMatchesEntityTag,
  weakEntityTag,
} from "../src/lib/conditional-cache";

const request = (headers: Record<string, string> = {}) =>
  new Request("https://index.example/jobs", { headers });

test("weak entity tags are stable SHA-256 validators", async () => {
  const tag = await weakEntityTag("snapshot-1");
  assert.match(tag, /^W\/"sha256-[0-9a-f]{64}"$/);
  assert.equal(tag, await weakEntityTag("snapshot-1"));
  assert.notEqual(tag, await weakEntityTag("snapshot-2"));
});

test("if-none-match matching is weak, list-aware, and supports the wildcard", async () => {
  const tag = await weakEntityTag("snapshot-1");
  assert.equal(requestMatchesEntityTag(request({ "if-none-match": tag }), tag), true);
  assert.equal(
    requestMatchesEntityTag(request({ "if-none-match": tag.replace("W/", "") }), tag),
    true
  );
  assert.equal(
    requestMatchesEntityTag(request({ "if-none-match": `"other", ${tag}, "third"` }), tag),
    true
  );
  assert.equal(requestMatchesEntityTag(request({ "if-none-match": "*" }), tag), true);
  assert.equal(requestMatchesEntityTag(request({ "if-none-match": '"other"' }), tag), false);
  assert.equal(requestMatchesEntityTag(request(), tag), false);
});

test("a matching request gets a bodiless 304 with the same headers", async () => {
  const tag = await weakEntityTag("snapshot-1");
  const response = await conditionalResponse(request({ "if-none-match": tag }), "payload", {
    cacheControl: "public, max-age=60",
    contentType: "text/plain; charset=utf-8",
    validator: "snapshot-1",
  });
  assert.equal(response.status, 304);
  assert.equal(await response.text(), "");
  assert.equal(response.headers.get("etag"), tag);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("access-control-expose-headers"), "ETag");
  assert.equal(response.headers.get("cache-control"), "public, max-age=60");
});

test("a stale request gets the body with merged headers", async () => {
  const response = await conditionalResponse(request({ "if-none-match": '"stale"' }), "payload", {
    cacheControl: "public, max-age=60",
    contentType: "text/plain; charset=utf-8",
    validator: "snapshot-1",
    headers: { "X-Snapshot": "snapshot-1" },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "payload");
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("x-snapshot"), "snapshot-1");
  assert.equal(response.headers.get("etag"), await weakEntityTag("snapshot-1"));
});

test("JSON responses serialize the value and honour the validator", async () => {
  const validator = JSON.stringify({ total: 1 });
  const fresh = await conditionalJsonResponse(request(), { total: 1 }, {
    cacheControl: "public, max-age=60",
    validator,
  });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get("content-type"), "application/json; charset=utf-8");
  assert.deepEqual(await fresh.json(), { total: 1 });
  const tag = await weakEntityTag(validator);
  const cached = await conditionalJsonResponse(request({ "if-none-match": tag }), { total: 1 }, {
    cacheControl: "public, max-age=60",
    validator,
  });
  assert.equal(cached.status, 304);
});
