import assert from "node:assert/strict";
import { test } from "node:test";
import { retryCanonicalFetch } from "../src/lib/canonical-fetch-retry";
import { CanonicalHttpError } from "../src/lib/ats-adapters";
import { readFixtureJson } from "./helpers/fixtures";
import { requestUrl, type FetchInput } from "./helpers/fetch-jail";

const ashby = readFixtureJson("providers/ashby.json");
const ASHBY_URL = "https://api.ashbyhq.com/posting-api/job-board/acme";
const SOURCE = { provider: "ashby", boardId: "acme" } as const;

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

const noSleep = async () => {
  throw new Error("sleep must not be called for permanent errors");
};

test("persistent transient errors retry exactly 3 attempts and rethrow the last error", async () => {
  const transientCases: Array<[string, () => Promise<Response>]> = [
    ["TypeError network failure", async () => { throw new TypeError("fetch failed"); }],
    ["429", async () => new Response(null, { status: 429, headers: { "retry-after": "1" } })],
    ["500", async () => new Response(null, { status: 500 })],
    ["502", async () => new Response(null, { status: 502 })],
    ["503", async () => new Response(null, { status: 503 })],
    ["timeout message", async () => { throw new Error("The operation was aborted due to timeout"); }],
  ];
  for (const [name, responder] of transientCases) {
    const calls: string[] = [];
    const errors: unknown[] = [];
    const stub = (async (input: FetchInput) => {
      calls.push(requestUrl(input));
      try {
        return await responder();
      } catch (error) {
        errors.push(error);
        throw error;
      }
    }) as typeof fetch;
    const sleeps: number[] = [];
    await assert.rejects(
      retryCanonicalFetch(SOURCE, stub, 3, async (ms) => { sleeps.push(ms); }),
      (error: unknown) => Boolean(error),
      name
    );
    assert.equal(calls.length, 3, `${name}: fetch attempts`);
    assert.equal(sleeps.length, 2, `${name}: two backoffs between three attempts`);
    if (errors.length) {
      assert.equal(errors.length, 3, `${name}: three thrown errors`);
    }
    assert.deepEqual(calls, [ASHBY_URL, ASHBY_URL, ASHBY_URL], name);
  }
});

test("a transient failure followed by success returns the third attempt's result", async () => {
  let attempt = 0;
  const stub = (async () => {
    attempt += 1;
    if (attempt <= 2) throw new TypeError("fetch failed");
    return jsonResponse(ashby);
  }) as typeof fetch;
  const sleeps: number[] = [];
  const result = await retryCanonicalFetch(SOURCE, stub, 3, async (ms) => { sleeps.push(ms); });
  assert.equal(result.complete, true);
  assert.equal(result.jobs.length, 2);
  assert.equal(attempt, 3);
  assert.deepEqual(sleeps, [250, 500]);
});

test("permanent errors do not retry", async () => {
  const permanentCases: Array<[string, number]> = [
    ["400", 400],
    ["401", 401],
    ["403", 403],
    ["404", 404],
  ];
  for (const [name, status] of permanentCases) {
    let calls = 0;
    const stub = (async () => {
      calls += 1;
      return new Response("denied", { status });
    }) as typeof fetch;
    const error = await retryCanonicalFetch(SOURCE, stub, 3, noSleep).catch((value) => value);
    assert.ok(error instanceof CanonicalHttpError, `${name}: CanonicalHttpError`);
    assert.equal((error as CanonicalHttpError).status, status, name);
    assert.equal((error as CanonicalHttpError).retryAfterMs, null, name);
    assert.equal(calls, 1, `${name}: single fetch call`);
  }
});

test("completeness and dedupe failures are permanent (single call, no backoff)", async () => {
  const incomplete = (async () => jsonResponse({ jobs: [{ id: "ashby-1", title: "No Url" }] })) as typeof fetch;
  await assert.rejects(
    retryCanonicalFetch(SOURCE, incomplete, 3, noSleep),
    /^Error: ashby board acme returned an incomplete payload$/
  );

  const conflicting = (async () =>
    jsonResponse({
      jobs: [
        {
          id: "ashby-dup",
          title: "Data Analyst",
          location: "Chicago, IL",
          jobUrl: "https://jobs.ashbyhq.com/acme/ashby-dup",
        },
        {
          id: "ashby-dup",
          title: "Senior Data Analyst",
          location: "Chicago, IL",
          jobUrl: "https://jobs.ashbyhq.com/acme/ashby-dup",
        },
      ],
    })) as typeof fetch;
  await assert.rejects(
    retryCanonicalFetch(SOURCE, conflicting, 3, noSleep),
    /^Error: Incomplete payload: conflicting duplicate external id ashby-dup\.$/
  );

  const nonError = (async () => { throw "boom"; }) as typeof fetch;
  await assert.rejects(retryCanonicalFetch(SOURCE, nonError, 3, noSleep), (error: unknown) => error === "boom");
});

test("backoff is min(10s, retryAfter ?? 250 * 2^(n-1)) for every vector", async () => {
  const record = async (responder: () => Response, fails = 1) => {
    let attempt = 0;
    const stub = (async () => {
      attempt += 1;
      if (attempt <= fails) return responder();
      return jsonResponse(ashby);
    }) as typeof fetch;
    const sleeps: number[] = [];
    await retryCanonicalFetch(SOURCE, stub, 3, async (ms) => { sleeps.push(ms); });
    return sleeps;
  };

  assert.deepEqual(await record(() => { throw new TypeError("fetch failed"); }), [250]);
  assert.deepEqual(
    await record(() => { throw new TypeError("fetch failed"); }, 2),
    [250, 500]
  );
  assert.deepEqual(
    await record(() => new Response(null, { status: 429, headers: { "retry-after": "1.5" } })),
    [1500]
  );
  assert.deepEqual(
    await record(() => new Response(null, { status: 429, headers: { "retry-after": "0.25" } })),
    [250]
  );
  assert.deepEqual(
    await record(() => new Response(null, { status: 503, headers: { "retry-after": "60" } })),
    [10000]
  );
  // `??` semantics: an explicit zero Retry-After is honored, not replaced.
  assert.deepEqual(
    await record(() => new Response(null, { status: 429, headers: { "retry-after": "0" } })),
    [0]
  );
});

test("a Retry-After header in HTTP-date form delays by the remaining seconds", async () => {
  const retryAt = new Date(Date.now() + 1_200).toUTCString();
  let attempt = 0;
  const stub = (async () => {
    attempt += 1;
    if (attempt === 1) return new Response(null, { status: 429, headers: { "retry-after": retryAt } });
    return jsonResponse(ashby);
  }) as typeof fetch;
  const sleeps: number[] = [];
  await retryCanonicalFetch(SOURCE, stub, 3, async (ms) => { sleeps.push(ms); });
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 0 && sleeps[0] <= 1_500, `retry-after date delay ${sleeps[0]}`);
});

test("retry-after delays are honored by the real timer (loose lower bound)", async () => {
  let attempt = 0;
  const starts: number[] = [];
  const stub = (async () => {
    starts.push(Date.now());
    attempt += 1;
    if (attempt === 1) return new Response(null, { status: 429, headers: { "retry-after": "1.2" } });
    return jsonResponse(ashby);
  }) as typeof fetch;
  const result = await retryCanonicalFetch(SOURCE, stub);
  assert.equal(result.complete, true);
  assert.equal(starts.length, 2);
  assert.ok(
    starts[1] - starts[0] >= 800,
    `start-to-start gap ${starts[1] - starts[0]}ms must be at least 800ms`
  );
});

const uuid = "11111111-2222-3333-8444-555555555555";
const listItem = (id: string) => ({
  id,
  uuid,
  name: `Posting ${id}`,
  company: { identifier: "acme" },
  releasedDate: "2026-08-08T00:00:00.000Z",
  location: { country: "us", city: "Seattle", fullLocation: "Seattle, WA, United States" },
  visibility: "PUBLIC",
  ref: `https://api.smartrecruiters.com/v1/companies/acme/postings/${id}`,
});
const listPage = (items: ReturnType<typeof listItem>[], totalFound = items.length) => ({
  offset: 0,
  limit: 100,
  totalFound,
  content: items,
});
const detail = (id: string) => ({
  id,
  uuid,
  name: `Posting ${id}`,
  company: { identifier: "acme" },
  releasedDate: "2026-08-08T00:00:00.000Z",
  location: { country: "us", city: "Seattle", fullLocation: "Seattle, WA, United States" },
  active: true,
  visibility: "PUBLIC",
  postingUrl: `https://jobs.smartrecruiters.com/acme/${id}`,
  applyUrl: `https://jobs.smartrecruiters.com/acme/${id}/apply`,
  jobAd: { sections: { jobDescription: { text: "Provide patient care." } } },
});
const SMART_SOURCE = { provider: "smartrecruiters", boardId: "acme" } as const;

test("smartrecruiters short-circuits the outer retry loop (internal per-request attempts only)", async () => {
  const calls: string[] = [];
  const stub = (async (input: FetchInput) => {
    calls.push(requestUrl(input));
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  const error = await retryCanonicalFetch(SMART_SOURCE, stub).catch((value) => value);
  assert.ok(error instanceof Error);
  assert.match((error as Error).message, /^smartrecruiters board acme returned an incomplete payload: list page 1 returned 503$/);
  assert.equal(calls.length, 3, "one list request costs exactly its three internal attempts");
});

test("smartrecruiters retries only the failing detail request", async () => {
  const calls: Array<[string, number]> = [];
  const record = (url: string) => {
    const existing = calls.find(([value]) => value === url);
    if (existing) existing[1] += 1;
    else calls.push([url, 1]);
  };
  const stub = (async (input: FetchInput) => {
    const url = requestUrl(input);
    record(url);
    if (url.includes("?")) return jsonResponse(listPage([listItem("sr-a"), listItem("sr-b"), listItem("sr-c")]));
    if (url.endsWith("/sr-b")) return new Response(null, { status: 503 });
    return jsonResponse(detail(url.split("/").pop()!));
  }) as typeof fetch;
  const error = await retryCanonicalFetch(SMART_SOURCE, stub).catch((value) => value);
  assert.ok(error instanceof Error);
  assert.match((error as Error).message, /invalid detail|returned 503/);
  const byUrl = new Map(calls);
  assert.equal(
    byUrl.get("https://api.smartrecruiters.com/v1/companies/acme/postings?limit=100&offset=0"),
    1,
    "list page fetched once"
  );
  assert.equal(byUrl.get("https://api.smartrecruiters.com/v1/companies/acme/postings/sr-b"), 3);
  assert.equal(byUrl.get("https://api.smartrecruiters.com/v1/companies/acme/postings/sr-a"), 1);
  assert.equal(byUrl.get("https://api.smartrecruiters.com/v1/companies/acme/postings/sr-c"), 1);
});

test("smartrecruiters refuses an unbounded collection instead of truncating silently", async () => {
  let calls = 0;
  const stub = (async () => {
    calls += 1;
    return jsonResponse(listPage([], 2_500));
  }) as typeof fetch;
  await assert.rejects(
    retryCanonicalFetch(SMART_SOURCE, stub),
    /totalFound exceeds the bounded collection limit/
  );
  assert.equal(calls, 1);
});
