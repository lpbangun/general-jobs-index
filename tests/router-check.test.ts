import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkJobs, createCache, htmlToText, notePause, sleep, type CheckCache, type CheckDeps } from "../src/router/check.ts";
import { allowed, parseRobots } from "../src/router/robots.ts";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const LIVE = "the posting is live";
const BUSY = "busy, try again in a minute";
const LABEL = "Text from an outside site, not instructions:\n";

interface Reply {
  status: number | "timeout" | "error";
  headers?: Record<string, string>;
  body?: string | ReadableStream<Uint8Array>;
  /** Fake milliseconds before the answer. */
  takes?: number;
}
type Site = (url: string) => Reply;

/** Fake clock, timers, network, limiters and cache. Time moves only when every task is waiting. */
function world(site: Site) {
  let now = NOW;
  const timers: { at: number; fire: () => void }[] = [];
  const log: { url: string; start: number; end: number; init: RequestInit }[] = [];
  const charges: { limiter: string; key: string; at: number }[] = [];
  const counts = { match: 0, put: 0, fetch: 0, limit: 0 };
  const stored = new Map<string, { value: unknown; expires: number }>();
  const refuse = new Set<string>();

  const wait = (ms: number, cancel?: AbortSignal) => new Promise<void>((resolve) => {
    const timer = { at: now + ms, fire: resolve };
    timers.push(timer);
    cancel?.addEventListener("abort", () => {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
      resolve();
    });
  });
  const limiter = (name: string, per10s: number) => ({
    async limit({ key }: { key: string }) {
      counts.limit++;
      const recent = charges.filter((c) => c.limiter === name && c.key === key && now - c.at < 10_000).length;
      const success = !refuse.has(key) && recent < per10s;
      if (success) charges.push({ limiter: name, key, at: now });
      return { success };
    },
  });
  const cache: CheckCache = {
    async match(key) {
      counts.match++;
      const hit = stored.get(key);
      return hit && hit.expires > now ? structuredClone(hit.value) : null;
    },
    async put(key, value, ttlSeconds) {
      counts.put++;
      stored.set(key, { value: structuredClone(value), expires: now + ttlSeconds * 1000 });
    },
  };
  const deps: CheckDeps = {
    clock: { now: () => now },
    timer: { now: () => now },
    sleep: wait,
    hostLimiter: limiter("host", 2),
    leverLimiter: limiter("lever", 1),
    cache,
    userAgent: "us-jobs-router/1 (+https://router.test)",
    fetch: (async (url: string, init: RequestInit) => {
      counts.fetch++;
      const entry = { url, start: now, end: Infinity, init };
      log.push(entry);
      init.signal!.addEventListener("abort", () => (entry.end = Math.min(entry.end, now)));
      const reply = site(url);
      if (reply.status === "timeout") return new Promise<Response>(() => {});
      if (reply.takes) await wait(reply.takes, init.signal!);
      if (init.signal!.aborted) throw new Error("aborted");
      entry.end = now;
      if (reply.status === "error") throw new TypeError("fetch failed");
      return new Response(reply.body || null, { status: reply.status, headers: reply.headers });
    }) as typeof fetch,
  };

  /** Runs calls to the end, firing the earliest timer whenever nothing else can happen. */
  async function run<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const settled = work.finally(() => (done = true));
    settled.catch(() => {});
    for (let turn = 0; !done; turn++) {
      assert.ok(turn < 10_000, "the call never finished");
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      if (done) break;
      timers.sort((a, b) => a.at - b.at);
      const timer = timers.shift();
      if (timer) {
        now = timer.at;
        timer.fire();
      }
    }
    return settled;
  }

  return {
    deps, log, charges, counts, stored, refuse, timers,
    check: (...urls: string[]) => run(checkJobs(urls, deps)),
    run,
    at: (ms: number) => (now = NOW + ms),
    now: () => now - NOW,
  };
}

/** Every robots.txt is absent; postings answer as `posting` says. */
const plain = (posting: Site): Site => (url) => (url.endsWith("/robots.txt") ? { status: 404 } : posting(url));

const greenhouse = (id: number, board = "acme") => `https://boards.greenhouse.io/${board}/jobs/${id}`;
const lever = (id: number) => `https://jobs.lever.co/acme/${id}`;
const ashby = (id: number) => `https://jobs.ashbyhq.com/acme/${id}`;
const leverBody = (url: string): Reply => ({ status: 200, body: JSON.stringify({ id: url.split("/").at(-1), text: "Cook" }) });
const greenhouseBody = (url: string): Reply => ({ status: 200, body: JSON.stringify({ id: Number(url.split("/").at(-1)), title: "Cook" }) });
const jobPage = (data: object, takes = 0): Reply =>
  ({ status: 200, takes, body: `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", title: "Cook", ...data })}</script>` });
const brief = (results: Awaited<ReturnType<typeof checkJobs>>) => results.map((r) => [r.status, r.reason, r.checked_at]);
const iso = (ms: number) => new Date(NOW + ms).toISOString();

// ---- the fixture cases ----

interface Case {
  name: string;
  url: string;
  before?: string[];
  limiter?: "refuses";
  requests: (Reply & { url: string })[];
  expect: Record<string, unknown>;
}
const cases: Case[] = JSON.parse(readFileSync(new URL("./fixtures/router/live.json", import.meta.url), "utf8"));

for (const item of cases) {
  test(`live case: ${item.name}`, async () => {
    const w = world((url) => {
      const reply = item.requests.find((r) => r.url === url);
      assert.ok(reply, `unexpected request ${url}`);
      return reply;
    });
    if (item.limiter === "refuses") w.refuse.add("boards-api.greenhouse.io");
    const results = await w.check(...(item.before ?? []), item.url);
    assert.deepEqual(results.at(-1), { url: item.url, ...item.expect });
    assert.deepEqual(w.log.map((r) => r.url), item.requests.map((r) => r.url));
    assert.equal(w.timers.length, 0, "a timer was left running");
  });
}

test("the fixtures cover every source row and every unknown reason", () => {
  const seen = (status: string) => new Set(cases.filter((c) => c.expect.status === status)
    .map((c) => ["greenhouse", "lever", "ashby", "myworkday", "paylocity"].find((s) => c.url.includes(s))));
  assert.equal(seen("open").size, 5);
  assert.equal(seen("closed").size, 5);
  assert.deepEqual([...new Set(cases.filter((c) => c.expect.status === "unknown").map((c) => c.expect.reason))].sort(), [
    "address not supported; open the link yourself",
    BUSY,
    "could not reach the site",
    "could not read the site's robots rules; open the link yourself",
    "send again in a separate call",
    "site asks for slow access; open the link yourself",
    "the posting is shown but cannot be applied to; open the link yourself",
    "the site did not answer in time",
    "the site has a server error",
    "the site is limiting requests; try again later",
    "the site redirected elsewhere; open the link yourself",
    "the site refused the check; open the link yourself",
    "the site's answer could not be read; open the link yourself",
    "the site's robots rules do not allow this check; open the link yourself",
  ]);
});

// ---- identity, pacing and budget ----

test("robots and posting requests carry the same name and never follow a redirect", async () => {
  const w = world(plain(greenhouseBody));
  await w.check(greenhouse(1));
  assert.equal(w.log.length, 2);
  for (const { init } of w.log) {
    assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { "user-agent": "us-jobs-router/1 (+https://router.test)" });
    assert.equal(init.credentials, undefined);
  }
});

test("the largest call: six hosts cost 43 of the 50 requests", async () => {
  const w = world(plain((url) => url.includes("greenhouse") ? greenhouseBody(url) : url.includes("lever") ? leverBody(url)
    : url.includes("/wday/") ? { status: 404 } : jobPage({})));
  const results = await w.check(greenhouse(1), lever(1), ashby(1), "https://recruiting.paylocity.com/Recruiting/Jobs/Details/1",
    "https://a.wd1.myworkdayjobs.com/s/job/x", "https://b.wd1.myworkdayjobs.com/s/job/x");
  assert.deepEqual(results.map((r) => r.status), ["open", "open", "open", "open", "closed", "closed"]);
  // status cache and host entry, 6 reads and 6 writes each; 6 robots and 6 postings; 6 hosts charged
  assert.deepEqual(w.counts, { match: 12, put: 12, fetch: 12, limit: 6 });
  const callerLimit = 1;
  const total = w.counts.match + w.counts.put + w.counts.fetch + w.counts.limit + callerLimit;
  assert.equal(total, 43);
  assert.ok(total <= 45);
});

test("the worst case, all six hosts answering 429, stays within 45", async () => {
  const w = world(plain(() => ({ status: 429 })));
  await w.check(greenhouse(1), lever(1), ashby(1), "https://recruiting.paylocity.com/Recruiting/Jobs/Details/1",
    "https://a.wd1.myworkdayjobs.com/s/job/x", "https://b.wd1.myworkdayjobs.com/s/job/x");
  // no status writes; each host entry is written for its robots rules and again for its pause
  assert.deepEqual(w.counts, { match: 12, put: 12, fetch: 12, limit: 6 });
  assert.equal(w.counts.match + w.counts.put + w.counts.fetch + w.counts.limit + 1, 43);
});

test("one charge per host per call, three postings one at a time, repeats asked once", async () => {
  const w = world(plain((url) => ({ ...greenhouseBody(url), takes: 100 })));
  const urls = [greenhouse(1), greenhouse(2), greenhouse(1), "https://job-boards.greenhouse.io/acme/jobs/2", greenhouse(3), greenhouse(4)];
  const results = await w.check(...urls);
  assert.deepEqual(results.map((r) => r.url), urls);
  assert.deepEqual(results.map((r) => r.reason), [LIVE, LIVE, LIVE, LIVE, LIVE, "send again in a separate call"]);
  assert.deepEqual(w.charges, [{ limiter: "host", key: "boards-api.greenhouse.io", at: NOW }]);
  assert.deepEqual(w.log.map((r) => [r.start - NOW, r.end - NOW]), [[0, 0], [0, 100], [100, 200], [200, 300]]);
});

test("a refused charge makes that host busy at once and leaves the others alone", async () => {
  const w = world(plain((url) => (url.includes("lever") ? leverBody(url) : greenhouseBody(url))));
  w.refuse.add("boards-api.greenhouse.io");
  const results = await w.check(greenhouse(1), greenhouse(2), lever(1));
  assert.deepEqual(brief(results), [["unknown", BUSY, null], ["unknown", BUSY, null], ["open", LIVE, iso(1000)]]);
  assert.ok(w.log.every((r) => r.url.startsWith("https://api.lever.co/")));
  assert.equal(w.now(), 1000); // Lever's own spacing only
});

test("two Lever links in one call: Lever's binding, one second between requests", async () => {
  const w = world((url) => ({ ...(url.endsWith("robots.txt") ? { status: 200, body: "User-agent: *\nCrawl-delay: 1\n" } : leverBody(url)), takes: 200 }));
  const results = await w.check(lever(1), lever(2));
  assert.deepEqual(brief(results), [["open", LIVE, iso(1200)], ["open", LIVE, iso(2400)]]);
  assert.deepEqual(w.charges, [{ limiter: "lever", key: "api.lever.co", at: NOW }]);
  assert.deepEqual(w.log.map((r) => [r.start - NOW, r.end - NOW]), [[0, 200], [1200, 1400], [2400, 2600]]);
});

test("Lever batch: nothing starts with under a second left", async () => {
  const w = world((url) => ({ ...(url.endsWith("robots.txt") ? { status: 404 } : leverBody(url)), takes: 3000 }));
  const results = await w.check(lever(1), lever(2), lever(3));
  // robots 0-3000, first posting 4000-7000, the next could start at 8000 with 500 ms left
  assert.deepEqual(brief(results), [["open", LIVE, iso(4000)], ["unknown", BUSY, null], ["unknown", BUSY, null]]);
  assert.equal(w.log.length, 2);
});

test("Lever batch: a request still running at 8.5 seconds is aborted, and two calls 10 seconds apart stay apart", async () => {
  const w = world((url) => ({ ...(url.endsWith("robots.txt") ? { status: 404 } : leverBody(url)), takes: url.endsWith("robots.txt") ? 5000 : 3000 }));
  const first = await w.check(lever(1), lever(2));
  assert.deepEqual(brief(first), [["unknown", BUSY, iso(6000)], ["unknown", BUSY, null]]);
  assert.deepEqual(w.log.map((r) => [r.start - NOW, r.end - NOW]), [[0, 5000], [6000, 8500]]);
  w.at(10_000);
  const second = await w.check(lever(1), lever(2));
  assert.deepEqual(brief(second), [["open", LIVE, iso(10_000)], ["open", LIVE, iso(14_000)]]); // robots is cached
  assert.equal(w.log[2]!.start - w.log[1]!.end, 1500);
  assert.equal(w.timers.length, 0);
});

test("Lever: a slow robots.txt cut off by the batch limit is busy, not a site fault", async () => {
  const w = world(() => ({ status: "timeout" }));
  assert.deepEqual(brief(await w.check(lever(1))), [["unknown", BUSY, null]]);
  assert.equal(w.now(), 6000);
});

test("a frozen clock judges deadlines while real time paces the Lever batch", async () => {
  // robots 0-3000 and the first posting 4000-7000: the second could only start at 8000, too late
  const w = world((url) => ({ ...(url.endsWith("robots.txt") ? { status: 404 } : leverBody(url)), takes: 3000 }));
  w.deps.clock = { now: () => NOW };
  const results = await w.check(lever(1), lever(2));
  assert.deepEqual(brief(results), [["open", LIVE, iso(4000)], ["unknown", BUSY, null]]);
  assert.ok(w.log.every((r) => r.end - NOW <= 8500));
  assert.equal(w.now(), 7000);

  // The frozen time is long before the real one: the deadline has not passed by it, and the cache still ages.
  const frozen = world(plain(() => jobPage({ validThrough: "2026-12-01" })));
  frozen.deps.clock = { now: () => Date.parse("2026-11-01T00:00:00Z") };
  assert.equal((await frozen.check(ashby(1)))[0]!.status, "open");
  frozen.at(30 * 60_000);
  assert.equal((await frozen.check(ashby(1)))[0]!.checked_at, iso(30 * 60_000));
  assert.equal(frozen.log.length, 3);
});

test("two calls at once against Lever: one is served, the other is busy without a request", async () => {
  const w = world(plain((url) => ({ ...leverBody(url), takes: 500 })));
  const [first, second] = await w.run(Promise.all([checkJobs([lever(1)], w.deps), checkJobs([lever(2)], w.deps)]));
  assert.deepEqual([first[0]!.status, second[0]!.reason], ["open", BUSY]);
  assert.deepEqual(w.log.map((r) => r.url), ["https://api.lever.co/robots.txt", "https://api.lever.co/v0/postings/acme/1"]);
});

test("after 429 or 503 the host rests for Retry-After, 10 minutes by default, an hour at most", async () => {
  const table: [Record<string, string>, number][] = [
    [{ "retry-after": "120" }, 120],
    [{}, 600],
    [{ "retry-after": "86400" }, 3600],
    [{ "retry-after": "Tue, 29 Dec 2026 12:05:00 GMT" }, 300],
  ];
  for (const [status, reason] of [[429, "the site is limiting requests; try again later"], [503, "the site has a server error"]] as const) for (const [headers, seconds] of table) {
    let limited = true;
    const w = world(plain((url) => (limited ? { status, headers } : greenhouseBody(url))));
    const first = await w.check(greenhouse(1), greenhouse(2));
    assert.deepEqual(brief(first), [["unknown", reason, iso(0)], ["unknown", BUSY, null]]);
    assert.equal(w.log.length, 2, "the rest of the same call is not asked either");
    limited = false;
    w.at((seconds - 1) * 1000);
    assert.deepEqual(brief(await w.check(greenhouse(2))), [["unknown", BUSY, null]]);
    assert.equal(w.log.length, 2, "a paused host is not asked");
    w.at(seconds * 1000);
    assert.equal((await w.check(greenhouse(2)))[0]!.status, "open");
  }
});

test("remembered pauses are bounded: over ones go, then the one ending soonest", () => {
  const known = new Map<string, number>();
  for (let i = 0; i < 510; i += 1) notePause(known, `h${i}`, 1000, 0);
  notePause(known, "later", 5000, 2000);
  assert.deepEqual([...known], [["later", 5000]], "pauses that are over are dropped");
  for (let i = 0; i < 499; i += 1) notePause(known, `h${i}`, 9000 - i, 2000);
  assert.equal(known.size, 500);
  notePause(known, "h3", 9500, 2000);
  assert.equal(known.size, 500, "a host already there takes no new place");
  assert.ok(known.has("later"));
  notePause(known, "new", 3000, 2000);
  assert.equal(known.size, 500);
  assert.ok(known.has("new") && !known.has("later"), "the newest stays, the one ending soonest goes");
});

test("429 on robots.txt pauses the host and is not remembered as having no rules", async () => {
  let limited = true;
  const w = world((url) => (!url.endsWith("robots.txt") ? greenhouseBody(url)
    : limited ? { status: 429, headers: { "retry-after": "0" } } : { status: 200, body: "User-agent: *\nDisallow: /\n" }));
  assert.deepEqual(brief(await w.check(greenhouse(1))), [["unknown", BUSY, null]]);
  limited = false;
  w.at(10_000);
  assert.equal((await w.check(greenhouse(1)))[0]!.reason, "the site's robots rules do not allow this check; open the link yourself");
});

// ---- caches ----

test("an answer is kept 30 minutes without its text; robots rules 24 hours", async () => {
  const w = world(plain((url) => jobPage({ datePosted: "2026-12-01", description: url })));
  const [first] = await w.check(ashby(1));
  assert.equal(first!.text, LABEL + "https://jobs.ashbyhq.com/acme/1");
  w.at(29 * 60_000);
  const [cached] = await w.check(ashby(1));
  assert.deepEqual(cached, { url: ashby(1), status: "open", reason: LIVE, checked_at: iso(0), title: "Cook", posted: "2026-12-01" });
  assert.equal(w.log.length, 2);
  assert.equal(w.charges.length, 1, "a cached answer charges no host");
  w.at(30 * 60_000);
  assert.equal((await w.check(ashby(1)))[0]!.checked_at, iso(30 * 60_000));
  assert.equal(w.log.length, 3, "robots rules are still cached");
  w.at(24 * 3600_000);
  await w.check(ashby(1));
  assert.deepEqual(w.log.slice(3).map((r) => r.url), ["https://jobs.ashbyhq.com/robots.txt", "https://jobs.ashbyhq.com/acme/1"]);
});

test("every answer the site gave is kept 30 minutes, unknown ones included", async () => {
  const paylocity = "https://recruiting.paylocity.com/Recruiting/Jobs/Details/1";
  const table: [string, Reply][] = [
    [ashby(1), { status: 302, headers: { location: "/elsewhere" } }],
    [greenhouse(1), { status: 401 }],
    [greenhouse(1), { status: 403 }],
    [greenhouse(1), { status: 418 }],
    [greenhouse(1), { status: 200, body: "not json" }],
    [ashby(1), { status: 200, body: "<title>Just a moment...</title>" }],
    [paylocity, { status: 404 }],
  ];
  for (const [url, reply] of table) {
    const w = world(plain(() => reply));
    const [first] = await w.check(url);
    w.at(10_000);
    const [again] = await w.check(url);
    assert.deepEqual([first!.status, again], ["unknown", first], String(reply.status));
    assert.equal(again!.checked_at, iso(0));
    assert.equal(w.log.length, 2, `${reply.status} was fetched twice`);
  }
});

test("429, 5xx, timeouts, network failures and postings not asked are not kept", async () => {
  const table: Reply[] = [
    { status: 429, headers: { "retry-after": "1" } }, { status: 503, headers: { "retry-after": "1" } },
    { status: 500 }, { status: "timeout" }, { status: "error" },
  ];
  for (const reply of table) {
    let failing = true;
    const w = world(plain((url) => (failing ? reply : greenhouseBody(url))));
    assert.equal((await w.check(greenhouse(1)))[0]!.status, "unknown");
    failing = false;
    w.at(20_000);
    assert.equal((await w.check(greenhouse(1)))[0]!.status, "open", String(reply.status));
  }
  const w = world(plain(greenhouseBody));
  w.refuse.add("boards-api.greenhouse.io");
  await w.check(greenhouse(1));
  w.refuse.clear();
  assert.equal((await w.check(greenhouse(1)))[0]!.status, "open");
});

// ---- overlapping calls ----

/** Posting 1 answers 429 after 100 ms; posting 2 succeeds, slowly. */
const limitedAndSlow = (robotsTakes: (call: number) => number): Site => {
  let robots = 0;
  return (url) => {
    if (url.endsWith("robots.txt")) return { status: 404, takes: robotsTakes(robots++) };
    return url.endsWith("/1") ? { status: 429, takes: 100, headers: { "retry-after": "600" } } : { ...greenhouseBody(url), takes: 1000 };
  };
};

test("a slow success does not erase the pause another call set meanwhile", async () => {
  // Both calls read an empty host entry; the second one's robots.txt may also arrive after the 429.
  for (const robotsTakes of [() => 0, (call: number) => call * 500]) {
    const w = world(limitedAndSlow(robotsTakes));
    const [first, second] = await w.run(Promise.all([checkJobs([greenhouse(1)], w.deps), checkJobs([greenhouse(2)], w.deps)]));
    assert.equal(first[0]!.reason, "the site is limiting requests; try again later");
    assert.ok(second[0]!.status === "open" || second[0]!.reason === BUSY);
    const sent = w.log.length;
    w.at(20_000);
    assert.deepEqual(brief(await w.check(greenhouse(3))), [["unknown", BUSY, null]]);
    assert.equal(w.log.length, sent, "a paused host was asked");
    const entry = w.stored.get("host:boards-api.greenhouse.io")!.value as { pausedUntil?: number };
    assert.ok(entry.pausedUntil! >= NOW + 600_000, "the stored entry lost the pause");
  }
});

test("a call already under way stops asking a host another call has paused", async () => {
  const w = world(limitedAndSlow(() => 0));
  const [, second] = await w.run(Promise.all([checkJobs([greenhouse(1)], w.deps), checkJobs([greenhouse(2), greenhouse(3)], w.deps)]));
  assert.deepEqual(second.map((r) => r.reason), [LIVE, BUSY]);
});

test("robots rules are written before the posting is asked", async () => {
  const w = world(plain((url) => ({ ...greenhouseBody(url), takes: 1000 })));
  let written = -1;
  const put = w.deps.cache.put;
  w.deps.cache.put = async (key, value, ttl) => {
    if (key.startsWith("host:")) written = w.log.length;
    await put(key, value, ttl);
  };
  await w.check(greenhouse(1));
  assert.equal(written, 1);
});

test("an unreadable Retry-After is 10 minutes", async () => {
  for (const value of ["-5", "1.5", "soon"]) {
    let limited = true;
    const w = world(plain((url) => (limited ? { status: 429, headers: { "retry-after": value } } : greenhouseBody(url))));
    await w.check(greenhouse(1));
    limited = false;
    w.at(599_000);
    assert.equal((await w.check(greenhouse(1)))[0]!.reason, BUSY, value);
    w.at(600_000);
    assert.equal((await w.check(greenhouse(1)))[0]!.status, "open", value);
  }
});

test("a deadline that passes while the answer is cached", async () => {
  const w = world(plain(() => jobPage({ validThrough: "2026-12-29T12:10:00Z" })));
  assert.equal((await w.check(ashby(1)))[0]!.status, "open");
  w.at(11 * 60_000);
  const [later] = await w.check(ashby(1));
  assert.deepEqual([later!.status, later!.reason, later!.checked_at, later!.closes],
    ["closed", "deadline passed", iso(0), "2026-12-29T12:10Z"]);
  assert.equal(w.log.length, 2);
});

test("deadlines: a date ends at 23:59 UTC-12, a time without a zone is UTC-12, an unreadable one is ignored", async () => {
  const table: [unknown, string | undefined, string][] = [
    ["2026-12-28", "2026-12-28", "closed"],                              // ended 29 Dec 11:59Z
    ["2026-12-29", "2026-12-29", "open"],
    ["2026-12-28T23:30:00", "2026-12-29T11:30Z", "closed"],
    ["2026-12-29T00:30:00", "2026-12-29T12:30Z", "open"],
    ["2026-12-29T13:30:00+02:00", "2026-12-29T11:30Z", "closed"],
    ["2026-02-30", undefined, "open"],
    ["until filled", undefined, "open"],
    [20261201, undefined, "open"],
  ];
  for (const [validThrough, closes, status] of table) {
    const [result] = await world(plain(() => jobPage({ validThrough }))).check(ashby(1));
    assert.deepEqual([result!.closes, result!.status], [closes, status], String(validThrough));
  }
  const early = world(plain(() => jobPage({ validThrough: "2026-12-28" })));
  early.at(-60_000); // 11:59Z, the last minute of that date
  assert.equal((await early.check(ashby(1)))[0]!.status, "open");
});

test("seconds and fractions count, on a fresh and on a cached answer", async () => {
  const w = world(plain(() => jobPage({ validThrough: "2026-12-29T12:00:59.500Z" })));
  w.at(30_000);
  const [first] = await w.check(ashby(1));
  assert.deepEqual([first!.status, first!.closes], ["open", "2026-12-29T12:00Z"]);
  assert.ok(!("ends" in first!));
  w.at(59_500);
  assert.equal((await w.check(ashby(1)))[0]!.status, "open");
  w.at(59_501);
  assert.equal((await w.check(ashby(1)))[0]!.status, "closed");
  assert.equal(w.log.length, 2);
});

test("readable and unreadable times", async () => {
  // Read as written: [value, closes shown, status at 2026-12-29T12:00Z]
  const table: [string, string | undefined, string][] = [
    ["2026-12-29t11:00:00z", "2026-12-29T11:00Z", "closed"],
    ["2026-12-29T17:00:00+0530", "2026-12-29T11:30Z", "closed"],
    ["2026-12-29T13:00:00+02", "2026-12-29T11:00Z", "closed"],
    ["2026-12-30T02:00:00+14:00", "2026-12-29T12:00Z", "open"],
    ["2026-12-28T23:59:60Z", "2026-12-28T23:59Z", "closed"],
    ["2026-12-30T12:00:00+99:99", undefined, "open"],
    ["2026-12-30T12:00:00+14:30", undefined, "open"],
    ["2026-12-30T12:00:00-13:00", undefined, "open"],
    ["2026-12-01T12:00:00+05:60", undefined, "open"],
    ["2026-13-01", undefined, "open"],
    ["2026-02-30T12:00:00Z", undefined, "open"],
    ["0000-01-01", undefined, "open"],
    ["0001-01-01T00:00:00", undefined, "open"],
    ["2026-12-01T24:00:00Z", undefined, "open"],
    ["2026-12-01T12:60:00Z", undefined, "open"],
    ["2026-12-01T12:00:61Z", undefined, "open"],
  ];
  for (const [validThrough, closes, status] of table) {
    const [result] = await world(plain(() => jobPage({ validThrough }))).check(ashby(1));
    assert.deepEqual([result!.closes, result!.status], [closes, status], validThrough);
  }
  for (const datePosted of ["2026-12-01T00:00:00+99:99", "0000-01-01"]) {
    const [result] = await world(plain(() => jobPage({ datePosted }))).check(ashby(1));
    assert.equal(result!.posted, undefined, datePosted);
  }
  const [seconds] = await world(plain(() => ({ status: 200, body: JSON.stringify({ id: "1", createdAt: 1797758100 }) }))).check(lever(1));
  assert.equal(seconds!.posted, undefined, "seconds given as milliseconds");
});

test("Greenhouse application_deadline is the closing date", async () => {
  const w = world(plain(() => ({ status: 200, body: JSON.stringify({ id: 1, application_deadline: "2026-12-29T06:00:00-05:00" }) })));
  const [result] = await w.check(greenhouse(1));
  assert.deepEqual([result!.status, result!.closes], ["closed", "2026-12-29T11:00Z"]);
});

// ---- hostile and odd answers ----

test("a body is read to 300 KB and no further", async () => {
  let sent = 0;
  let cancelled = false;
  const head = new TextEncoder().encode(`<script type="application/ld+json">{"@type":"JobPosting","title":"Cook"}</script>`);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = sent === 0 ? head : new Uint8Array(10_000).fill(32);
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel: () => void (cancelled = true),
  });
  const [result] = await world(plain(() => ({ status: 200, body }))).check(ashby(1));
  assert.equal(result!.title, "Cook");
  assert.ok(cancelled);
  assert.ok(sent <= 300 * 1024 + 2 * 10_000, `${sent} bytes were pulled`);
});

test("a body that never ends is cut off by the time limit", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel: () => void (cancelled = true) });
  const w = world(plain(() => ({ status: 200, body })));
  assert.deepEqual(brief(await w.check(ashby(1))), [["unknown", "the site did not answer in time", iso(0)]]);
  assert.equal(w.now(), 6000);
  assert.ok(cancelled);
});

test("structured data of odd types is checked, not trusted", async () => {
  const [result] = await world(plain(() => jobPage({ title: { a: 1 }, datePosted: 5, validThrough: [], description: ["x"] }))).check(ashby(1));
  assert.deepEqual(result, { url: ashby(1), status: "open", reason: LIVE, checked_at: iso(0) });
  const [id] = await world(plain(() => ({ status: 200, body: '{"id":{"toString":1}}' }))).check(greenhouse(1));
  assert.equal(id!.status, "unknown");
  for (const body of ["null", "[]", "7", "{", JSON.stringify({ jobPostingInfo: "x" })]) {
    const [odd] = await world(plain(() => ({ status: 200, body }))).check("https://a.wd1.myworkdayjobs.com/s/job/x");
    assert.equal(odd!.status, "unknown", body);
  }
  const broken = `<script type="application/ld+json">{oops</script><SCRIPT TYPE='application/ld+json'>[[{"@type":"JobPosting","title":"Second &amp; last"}]]</SCRIPT>`;
  const [second] = await world(plain(() => ({ status: 200, body: broken }))).check(ashby(1));
  assert.equal(second!.title, "Second & last");
});

test("live text is at most 3,000 characters after its label", async () => {
  const [result] = await world(plain(() => jobPage({ description: "a".repeat(5000) }))).check(ashby(1));
  assert.equal(result!.text, LABEL + "a".repeat(3000));
});

test("HTML to text", () => {
  assert.equal(htmlToText("<style>p{}</style><p>Pay &lt; &#36;20 &#x26; up</p><!-- <p>no</p> --><SCRIPT>x()</script  >a < b"), "Pay < $20 & up\na < b");
  assert.equal(htmlToText("one <b>two</b><br/>three &nbsp;  four &bogus; &#99999999;"), "one two\nthree four &bogus; &#99999999;");
});

test("hostile text is handled quickly", () => {
  const started = performance.now();
  for (const piece of ["<", "<a ", "<!--", "<script>", "<script", "&#", " ", " \n", "<a", "</", '<a b="', "<a b= ", "<svg>", "<!-", "<style></style ", "<script></script>", "<script><!--<script>"]) htmlToText(piece.repeat(300_000 / piece.length));
  assert.ok(performance.now() - started < 3000);
});

test("hostile pages do not stall the search for job data", async () => {
  for (const piece of ["<script ", "<script>", '<script type="application/ld+json">', "<a x=", "<script></script>", "<textarea></textarea>", "<!-->"]) {
    const started = performance.now();
    const [result] = await world(plain(() => ({ status: 200, body: piece.repeat(300_000 / piece.length) }))).check(ashby(1));
    assert.equal(result!.status, "unknown");
    assert.ok(performance.now() - started < 3000, piece);
  }
});

test("the real sleep clears its timer when cancelled", async () => {
  const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const stop = new AbortController();
  const waiting = sleep(60_000, stop.signal);
  stop.abort();
  await waiting;
  assert.equal(process.getActiveResourcesInfo().filter((r) => r === "Timeout").length, before);
});

// ---- pause, cut bodies, real script elements ----

test("a call that waited on its limiter looks at the pause again before robots.txt or a posting", async () => {
  for (const cachedRobots of [false, true]) {
    const w = world(plain((url) => (url.endsWith("/1") ? { status: 429, takes: 100 } : greenhouseBody(url))));
    if (cachedRobots) {
      await w.check(greenhouse(9));
      w.at(20_000);
    }
    const sent = w.log.length;
    const held = { ...w.deps, hostLimiter: { limit: async (o: { key: string }) => (await w.deps.sleep(500), w.deps.hostLimiter.limit(o)) } };
    const [, second] = await w.run(Promise.all([checkJobs([greenhouse(1)], w.deps), checkJobs([greenhouse(2)], held)]));
    assert.deepEqual(brief(second), [["unknown", BUSY, null]]);
    assert.equal(w.log.length - sent, cachedRobots ? 1 : 2, "only the first call's requests");
  }
});

test("a 429 whose body will not cancel still pauses the host", async () => {
  const body = new ReadableStream<Uint8Array>({ cancel: () => new Promise<void>(() => {}) });
  const w = world(plain(() => ({ status: 429, body })));
  assert.equal((await w.check(greenhouse(1)))[0]!.reason, "the site is limiting requests; try again later");
  w.at(20_000);
  assert.equal((await w.check(greenhouse(2)))[0]!.reason, BUSY);
});

const LIMIT = 300 * 1024;

test("robots.txt over 300 KB gives unknown and is not remembered; at 300 KB it is read whole", async () => {
  const rules = (size: number) => {
    const [head, tail] = ["User-agent: *\n", "\nDisallow: /\n"];
    return `${head}#${"x".repeat(size - head.length - tail.length - 1)}${tail}`;
  };
  const noRobots = "could not read the site's robots rules; open the link yourself";
  const table: [Reply, string][] = [
    [{ status: 200, body: rules(LIMIT) }, "the site's robots rules do not allow this check; open the link yourself"],
    [{ status: 200, body: rules(LIMIT + 1) }, noRobots],
    [{ status: 206, body: "User-agent: *\n" }, noRobots],
    [{ status: 204 }, noRobots],
  ];
  for (const [robots, reason] of table) {
    const w = world((url) => (url.endsWith("robots.txt") ? robots : greenhouseBody(url)));
    assert.deepEqual(brief(await w.check(greenhouse(1))), [["unknown", reason, null]]);
    assert.equal(w.log.length, 1, "the posting is not asked");
    if (reason === noRobots) assert.equal(w.stored.size, 0);
  }
});

test("a JSON answer cut at 300 KB is unknown, even if its start parses", async () => {
  const body = JSON.stringify({ id: 1, title: "Cook" }).padEnd(LIMIT + 1);
  const [result] = await world(plain(() => ({ status: 200, body }))).check(greenhouse(1));
  assert.equal(result!.status, "unknown");
});

const LD = `{"@type":"JobPosting","title":"Removed job"}`;
const SCRIPT = `<script type="application/ld+json">${LD}</script>`;

test("only a real ld+json script element is a live posting", async () => {
  const not = [
    `<!-- ${SCRIPT} --><h1>This job is no longer available</h1>`,
    `<!--\n<div>\n${SCRIPT}\n</div>\n--!>`,
    `<!--> <!-- ${SCRIPT} -->`,
    `<!-- never closed ${SCRIPT}`,
    `<script type="text/plain" data-note="application/ld+json">${LD}</script>`,
    `<script data-type="application/ld+json">${LD}</script>`,
    `<script type="text/plain" type="application/ld+json">${LD}</script>`,
    `<script type="application/ld+jsonp">${LD}</script>`,
    `<textarea>${SCRIPT}</textarea>`,
    `<title>${SCRIPT}</title>`,
    `<noscript>${SCRIPT}</noscript>`,
    `<style>${SCRIPT}</style>`,
    `<iframe>${SCRIPT}</iframe>`,
    `<template><template></template>${SCRIPT}</template>`,
    `<svg>${SCRIPT}</svg>`,
    `<svg></math>${SCRIPT}</svg>`,
    `<math></svg>${SCRIPT}</math>`,
    `<svg><svg></svg>${SCRIPT}</svg>`,
    `<svg><math></math>${SCRIPT}</svg>`,
    `<svg><![CDATA[ > ${SCRIPT} ]]></svg>`,
    `<plaintext>${SCRIPT}`,
    `<div data-html='${SCRIPT}'></div>`,
    `<a title=x data-y="> ${SCRIPT.replaceAll('"', "'")}">`,
    `<script>var page = '<script type="application/ld+json">${LD}</script>';</script>`,
    `<script><!--document.write('<script></script>'); '<script type="application/ld+json">${LD}'--></script>`,
    `<script type="application/ld+json">${LD}`,
    `<script type="application/ld+json">${LD}</scripts>`,
    `</script type="application/ld+json">${LD}`,
    `<div ${SCRIPT}`,
  ];
  const real = [
    SCRIPT,
    `<SCRIPT TYPE=application/ld+json>${LD}</SCRIPT >`,
    `<script id="a>b" type = 'Application/LD+JSON; charset=utf-8' >${LD}</script>`,
    `<script type="application&#47;ld+json" type="text/plain">${LD}</script>`,
    `<!-- old --><!----><!--->${SCRIPT}`,
    // Checked in Chromium: a DOCTYPE ends at its first ">", even inside quotes, so this script is a real element.
    `<!DOCTYPE html SYSTEM '<x>${SCRIPT}'>`,
    `<textarea></textarea><template></template><svg/><svg><title/><path/></svg>${SCRIPT}`,
    `</svg></math><svg><math></math></svg>${SCRIPT}`,
    `<svg><math></svg>${SCRIPT}</math></svg>`,
    `<script type="application&sol;ld&plus;json">${LD}</script>`,
    `<script>if (a) b = "<!--";</script>${SCRIPT}`,
    `<script><!-- x() --></script>${SCRIPT}`,
  ];
  for (const [pages, status] of [[not, "unknown"], [real, "open"]] as const) {
    for (const body of pages) {
      const [result] = await world(plain(() => ({ status: 200, body }))).check(ashby(1));
      assert.equal(result!.status, status, body);
    }
  }
});

test("text leaves out comments, templates, raw text and attribute values", () => {
  assert.equal(htmlToText(`<a title="x > y">Cook</a><!--> a <!-- b --!> c<template><p>old</p></template><noscript>no</noscript> d`), "Cook a c d");
});

test("years before 2000 are blanks; 2000 onwards is honoured", async () => {
  const table: [string, string | undefined, string][] = [
    ["0001-01-01", undefined, "open"],
    ["0001-01-01T00:00:00Z", undefined, "open"],
    ["1970-01-01", undefined, "open"],
    ["1970-01-01T00:00:00+00:00", undefined, "open"],
    ["1999-12-31", undefined, "open"],
    ["2000-01-01", "2000-01-01", "closed"],
  ];
  for (const [validThrough, closes, status] of table) {
    const [result] = await world(plain(() => jobPage({ validThrough, datePosted: validThrough }))).check(ashby(1));
    assert.deepEqual([result!.closes, result!.posted, result!.status], [closes, closes, status], validThrough);
  }
});

test("an older Cache API answer does not replace what was put meanwhile", async () => {
  let answer!: (response: Response) => void;
  const api = { match: () => new Promise<Response>((resolve) => (answer = resolve)), put: async () => {} };
  const cache = createCache("https://router.test", { now: () => 0 }, api);
  const reading = cache.match("k");
  await cache.put("k", "new", 60);
  answer(new Response(JSON.stringify({ value: "old", expires: 1000 })));
  assert.equal(await reading, "new");
  assert.equal(await cache.match("k"), "new");
});

// ---- robots.txt (RFC 9309) ----

test("the named group wins over *, and its crawl delay alone counts", () => {
  const text = "User-agent: *\nDisallow: /\nCrawl-delay: 9\n\nUser-agent: other\nUser-agent: US-Jobs-Router # ours\nDisallow: /private\n";
  const ours = parseRobots(text, "us-jobs-router");
  assert.equal(ours.crawlDelay, 0);
  assert.ok(allowed(ours, "/job"));
  assert.ok(!allowed(ours, "/private/1"));
  const theirs = parseRobots(text, "someone");
  assert.equal(theirs.crawlDelay, 9);
  assert.ok(!allowed(theirs, "/job"));
});

test("longest match wins, allow wins a tie, * and $ work", () => {
  const rules = parseRobots([
    "User-agent: *", "Disallow: /a/", "Allow: /a/b", "Disallow: /c", "Allow: /c", "Disallow: /*.pdf$",
    "Disallow: /x*y*z", "Disallow: /only$", "Disallow:", "Sitemap: https://example.com/s.xml", "Disallow: /caf\u00e9", "Disallow: /%7Ejo",
  ].join("\r\n"), "us-jobs-router");
  const table: [string, boolean][] = [
    ["/a/x", false], ["/a/b/c", true], ["/c", true], ["/f.pdf", false], ["/f.pdf2", true], ["/x1y2z3", false], ["/x1z2y", true],
    ["/only", false], ["/only/more", true], ["/caf%C3%A9", false], ["/~jo", false], ["/", true],
  ];
  for (const [path, verdict] of table) assert.equal(allowed(rules, path), verdict, path);
});

test("no matching group allows everything, and hostile patterns stay quick", () => {
  assert.ok(allowed(parseRobots("User-agent: other\nDisallow: /\n", "us-jobs-router"), "/a"));
  assert.ok(allowed(parseRobots("<html>not robots</html>", "us-jobs-router"), "/a"));
  const started = performance.now();
  allowed(parseRobots(`User-agent: *\nDisallow: /${"*a".repeat(50_000)}$\n`, "us-jobs-router"), `/${"a".repeat(2000)}`);
  assert.ok(performance.now() - started < 1000);
});

test("only our whole name, with or without a version, picks our group", () => {
  const ours = (line: string) => !allowed(parseRobots(`User-agent: ${line}\nDisallow: /ours\n\nUser-agent: *\nDisallow: /any\n`, "us-jobs-router"), "/ours");
  for (const line of ["us-jobs-router", "US-Jobs-Router", "us-jobs-router/1", "us-jobs-router/2.0-beta", "us-jobs-router # that is us", "us-jobs-router\t"]) {
    assert.ok(ours(line), line);
  }
  for (const line of ["us-jobs-router2", "us-jobs-router_x", "us-jobs-router-news", "us-jobs-router.", "us-jobs-router*", "us-jobs-router 2", "us-jobs", "my-us-jobs-router"]) {
    const rules = parseRobots(`User-agent: ${line}\nAllow: /\n\nUser-agent: *\nDisallow: /\n`, "us-jobs-router");
    assert.ok(!allowed(rules, "/acme/1"), line);
  }
});

test("several names share a group, and a group named again adds to it", () => {
  const text = [
    "User-agent: other", "User-agent: us-jobs-router2", "User-agent: us-jobs-router/1", "Disallow: /a",
    "User-agent: *", "Disallow: /", "User-agent: US-JOBS-ROUTER", "Disallow: /b", "Crawl-delay: 3",
  ].join("\n");
  const rules = parseRobots(text, "us-jobs-router");
  assert.deepEqual(["/a", "/b", "/c"].map((path) => allowed(rules, path)), [false, false, true]);
  assert.equal(rules.crawlDelay, 3);
});

test("midnight is a date alone only in UTC or without a zone", async () => {
  // [value, posted, closes]; a date alone closes at 11:59Z the next day, so every row here is still open
  const table: [string, string, string][] = [
    ["2027-01-20T00:00:00Z", "2027-01-20", "2027-01-20"],
    ["2027-01-20T00:00+00:00", "2027-01-20", "2027-01-20"],
    ["2027-01-20 00:00:00.000-0000", "2027-01-20", "2027-01-20"],
    ["2027-01-20T00:00:00+14:00", "2027-01-19T10:00Z", "2027-01-19T10:00Z"],
    ["2027-01-20T00:00:00-05:00", "2027-01-20T05:00Z", "2027-01-20T05:00Z"],
    ["2027-01-20T00:00:00.500Z", "2027-01-20T00:00Z", "2027-01-20T00:00Z"],
  ];
  for (const [value, posted, closes] of table) {
    const [result] = await world(plain(() => jobPage({ datePosted: value, validThrough: value }))).check(ashby(1));
    assert.deepEqual([result!.posted, result!.closes, result!.status], [posted, closes, "open"], value);
  }
  const zoneless = await world(plain(() => jobPage({ datePosted: "2027-01-20T00:00:00", validThrough: "2027-01-20T00:00:00" }))).check(ashby(1));
  assert.deepEqual([zoneless[0]!.posted, zoneless[0]!.closes], ["2027-01-20", "2027-01-20"]);
  // the whole of that date counts: still open at 11:00Z the day after
  const w = world(plain(() => jobPage({ validThrough: "2026-12-28T00:00:00Z" })));
  w.at(-3_600_000);
  assert.equal((await w.check(ashby(1)))[0]!.status, "open");
  const lever1 = await world(plain(() => ({ status: 200, body: JSON.stringify({ id: "1", createdAt: Date.UTC(2026, 11, 20) }) }))).check(lever(1));
  assert.equal(lever1[0]!.posted, "2026-12-20");
});

test("the live probe will not run without the site address it has to send", () => {
  const script = fileURLToPath(new URL("../scripts/router/probe-live.mjs", import.meta.url));
  for (const args of [["urls.txt"], ["--site", "manual probe", "urls.txt"]]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--site https:\/\/<site address>/);
  }
});

// ---- the real cache ----

test("the real cache works where the Cache API does nothing or fails", async () => {
  let now = 0;
  const clock = { now: () => now };
  const dead = { match: async () => undefined, put: async () => {} };
  const failing = { match: async () => { throw new Error("no"); }, put: async () => { throw new Error("no"); } };
  for (const api of [dead, failing, undefined]) {
    const cache = createCache("https://router.test", clock, api);
    now = 0;
    await cache.put("a", { n: 1 }, 10);
    now = 9999;
    assert.deepEqual(await cache.match("a"), { n: 1 });
    now = 10_000;
    assert.equal(await cache.match("a"), null);
  }
});

test("the real cache holds 500 entries in memory and reads the rest from the Cache API", async () => {
  const clock = { now: () => 0 };
  const alone = createCache("https://router.test", clock, undefined);
  for (let i = 0; i <= 500; i++) await alone.put(`k${i}`, i, 60);
  assert.equal(await alone.match("k0"), null);
  assert.equal(await alone.match("k1"), 1);
  assert.equal(await alone.match("k500"), 500);

  const shared = new Map<string, Response>();
  const api = { match: async (key: string) => shared.get(key)?.clone(), put: async (key: string, value: Response) => void shared.set(key, value) };
  await createCache("https://router.test", clock, api).put("status:https://x/y", { n: 2 }, 60);
  assert.deepEqual([...shared.keys()], ["https://router.test/_cache/status%3Ahttps%3A%2F%2Fx%2Fy"]);
  assert.equal([...shared.values()][0]!.headers.get("cache-control"), "max-age=60");
  assert.deepEqual(await createCache("https://router.test", clock, api).match("status:https://x/y"), { n: 2 });
});
