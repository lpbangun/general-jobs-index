import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CanonicalHttpError,
  canonicalEndpoint,
  fetchCanonicalBoard,
} from "../src/lib/ats-adapters";
import { readFixtureJson, readFixtureText } from "./helpers/fixtures";
import { requestUrl, type FetchInput } from "./helpers/fetch-jail";

const ashby = readFixtureJson("providers/ashby.json");
const workable = readFixtureJson("providers/workable.json");
const personio = readFixtureText("providers/personio-board.xml");
const PERSONIO_BOARD = "acme.jobs.personio.de";

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

test("canonicalEndpoint builds the ported endpoint for every family", () => {
  assert.equal(
    canonicalEndpoint("ashby", "acme"),
    "https://api.ashbyhq.com/posting-api/job-board/acme"
  );
  assert.equal(
    canonicalEndpoint("greenhouse", "acme"),
    "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true"
  );
  assert.equal(canonicalEndpoint("lever", "acme"), "https://api.lever.co/v0/postings/acme?mode=json");
  assert.equal(
    canonicalEndpoint("workable", "acme"),
    "https://www.workable.com/api/accounts/acme?details=true"
  );
  assert.equal(canonicalEndpoint("recruitee", "Acme"), "https://acme.recruitee.com/api/offers/");
  assert.equal(
    canonicalEndpoint("personio", "ACME.jobs.personio.de"),
    "https://acme.jobs.personio.de/xml?language=en"
  );
  assert.equal(
    canonicalEndpoint("smartrecruiters", "acme"),
    "https://api.smartrecruiters.com/v1/companies/acme/postings?limit=100&offset=0"
  );
  assert.equal(canonicalEndpoint("structured", "https://acme.example/careers"), "https://acme.example/careers");
});

test("canonicalEndpoint rejects invalid board ids with the ported messages", () => {
  assert.throws(() => canonicalEndpoint("recruitee", "acme_inc"), /^Error: Invalid Recruitee board ID\.$/);
  assert.throws(() => canonicalEndpoint("personio", "acme.example.com"), /^Error: Invalid Personio board ID\.$/);
  assert.throws(
    () => canonicalEndpoint("smartrecruiters", "acme inc"),
    /^Error: Invalid SmartRecruiters board ID\.$/
  );
  assert.throws(
    () => canonicalEndpoint("manual", "acme"),
    /^Error: Manual sources do not have a canonical endpoint\.$/
  );
});

test("fetchCanonicalBoard returns the normalized board plus the observed identity list", async () => {
  const calls: string[] = [];
  const stub = (async (input: FetchInput) => {
    calls.push(requestUrl(input));
    return jsonResponse(ashby);
  }) as typeof fetch;
  const result = await fetchCanonicalBoard("ashby", "acme", stub);
  assert.deepEqual(calls, ["https://api.ashbyhq.com/posting-api/job-board/acme"]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.jobs.map((job) => job.externalId), ["ashby-1", "ashby-2"]);
  assert.deepEqual(result.observedJobs, [
    { externalId: "ashby-1", canonicalUrl: "https://jobs.ashbyhq.com/acme/ashby-1" },
    { externalId: "ashby-2", canonicalUrl: "https://jobs.ashbyhq.com/acme/ashby-2" },
  ]);
});

test("fetchCanonicalBoard throws CanonicalHttpError with Retry-After parsing", async () => {
  const notFound = (async () => new Response("gone", { status: 404 })) as typeof fetch;
  const error = await fetchCanonicalBoard("ashby", "acme", notFound).catch((value) => value);
  assert.ok(error instanceof CanonicalHttpError);
  assert.equal((error as CanonicalHttpError).status, 404);
  assert.equal((error as CanonicalHttpError).retryAfterMs, null);
  assert.equal((error as CanonicalHttpError).message, "ashby board acme returned 404");

  const throttled = (async () =>
    new Response("slow down", { status: 429, headers: { "retry-after": "2" } })) as typeof fetch;
  const throttledError = await fetchCanonicalBoard("ashby", "acme", throttled).catch((value) => value);
  assert.equal((throttledError as CanonicalHttpError).retryAfterMs, 2000);
});

test("a discarded response body is released before the error propagates", async () => {
  let response: Response | null = null;
  const stub = (async () => {
    response = new Response("denied", { status: 403 });
    return response;
  }) as typeof fetch;
  await assert.rejects(fetchCanonicalBoard("ashby", "acme", stub), CanonicalHttpError);
  assert.equal((response as Response | null)?.bodyUsed, true);
});

test("personio requires an XML response and a payload the strict parser accepts", async () => {
  const html = (async () =>
    new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  await assert.rejects(
    fetchCanonicalBoard("personio", PERSONIO_BOARD, html),
    /^Error: personio board acme\.jobs\.personio\.de returned an incomplete payload: non-XML response$/
  );

  const brokenXml = (async () =>
    new Response(personio.replace("<office>Munich</office>", "<office>Munich</offic>"), {
      status: 200,
      headers: { "content-type": "application/xml" },
    })) as typeof fetch;
  await assert.rejects(
    fetchCanonicalBoard("personio", PERSONIO_BOARD, brokenXml),
    /^Error: personio board acme\.jobs\.personio\.de returned an incomplete payload$/
  );

  const ok = (async () =>
    new Response(personio, { status: 200, headers: { "content-type": "application/xml; charset=utf-8" } })) as typeof fetch;
  const result = await fetchCanonicalBoard("personio", PERSONIO_BOARD, ok);
  assert.deepEqual(result.jobs.map((job) => job.externalId), ["1001", "1002"]);
});

test("workable requires a JSON response, a bounded body, and the strict gate", async () => {
  const html = (async () =>
    new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  await assert.rejects(
    fetchCanonicalBoard("workable", "acme", html),
    /^Error: workable board acme returned an incomplete payload: non-JSON response$/
  );

  const invalidJson = (async () =>
    new Response("{not json", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  await assert.rejects(
    fetchCanonicalBoard("workable", "acme", invalidJson),
    /^Error: workable board acme returned an incomplete payload: /
  );

  const incomplete = (async () => jsonResponse({ jobs: [] })) as typeof fetch;
  const result = await fetchCanonicalBoard("workable", "acme", incomplete);
  assert.equal(result.complete, true);
  assert.deepEqual(result.jobs, []);

  const ok = (async () => jsonResponse(workable)) as typeof fetch;
  const complete = await fetchCanonicalBoard("workable", "acme", ok);
  assert.deepEqual(complete.jobs.map((job) => job.externalId), ["WK1"]);
  assert.deepEqual(complete.observedJobs, [
    { externalId: "WK1", canonicalUrl: "https://apply.workable.com/acme/j/WK1/" },
  ]);
});
