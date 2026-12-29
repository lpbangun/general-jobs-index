// The Worker's JSON routes, limits and request budget, over the fixture index. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";

import worker, { type Env } from "../src/router/worker.ts";
import { hash, wordsOf } from "../src/router/words.ts";

const NOW = "2026-12-29T08:00:00Z"; // the fixture's build time
const ORIGIN = "https://router.test";

function makeEnv(overrides: Partial<Env> = {}, log: string[] = []): Env {
  const limiter = (name: string) => ({
    async limit({ key }: { key: string }) {
      log.push(`${name} ${key}`);
      return { success: true };
    },
  });
  return {
    ASSETS: {
      async fetch(url) {
        const path = new URL(url).pathname;
        log.push(`asset ${path.slice(1)}`);
        try {
          return new Response(new Uint8Array(readFileSync(new URL(`./fixtures/router/index${path}`, import.meta.url))));
        } catch {
          return new Response("not found", { status: 404 });
        }
      },
    },
    HOSTS: limiter("hosts"),
    LEVER: limiter("lever"),
    CALLERS: limiter("callers"),
    ROUTER_FIXED_NOW: NOW,
    ...overrides,
  };
}

const send = (path: string, env = makeEnv(), init?: RequestInit) => worker.fetch(new Request(ORIGIN + path, init), env);
const link = (path: string, input: unknown) => `${path}?q=${encodeURIComponent(JSON.stringify(input))}`;
const get = async (path: string, input: unknown, env = makeEnv()) => {
  const response = await send(link(path, input), env);
  return { response, body: await response.json() as any };
};
const mcpBody = (name: string, args: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const mcp = async (name: string, args: unknown, env = makeEnv()) => {
  const response = await send("/mcp", env, { method: "POST", body: mcpBody(name, args) });
  return (await response.json() as any).result;
};

const POSTING = "https://job-boards.greenhouse.io/acme/jobs/101";

/** Stands in for the network. Every outside address must be listed here. */
async function withNetwork<T>(log: string[], run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input);
    log.push(`outside ${url.hostname}${url.pathname}`);
    if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
    if (url.hostname === "boards-api.greenhouse.io") {
      return Response.json({ id: 101, title: "Welder", first_published: "2026-12-20T10:00:00Z", content: "Weld things." });
    }
    if (url.hostname === "api.lever.co") return Response.json({ id: "aaaa", text: "Welder", createdAt: Date.parse("2026-12-20T10:00:00Z") });
    if (url.hostname.endsWith(".myworkdayjobs.com")) {
      return Response.json({ jobPostingInfo: { posted: true, canApply: true, title: "Welder", startDate: "2026-12-20" } });
    }
    return new Response('<script type="application/ld+json">{"@type":"JobPosting","title":"Welder"}</script>');
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("each JSON route gives the same object as its MCP tool", async () => {
  for (const [path, name, input] of [
    ["/search", "search_jobs", { titles: ["registered nurse", "nurse"], states: ["CA"], days: 30 }],
    ["/employers", "find_employers", { titles: ["machinist"], states: ["OH", "TX"], days: 30 }],
    ["/recipes", "search_recipes", { titles: ["cashier"], place: { town: "Dayton", state: "OH" } }],
    ["/titles", "related_titles", { titles: ["forklift operator"] }],
    ["/check", "check_jobs", { urls: [POSTING, "https://www.linkedin.com/jobs/view/1"] }],
  ] as const) {
    await withNetwork([], async () => {
      const { response, body } = await get(path, input);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.equal(body.index_built_at, NOW);
      assert.equal(body.source_snapshot_at, "2026-12-29T06:30:00Z");
      assert.equal(typeof body.next_step, "string");
      assert.equal(body.stale_warning, undefined);
      const other = (await mcp(name, input)).structuredContent;
      // checked_at is when each call asked the posting, in real time.
      for (const result of [...(body.results ?? []), ...(other.results ?? [])]) if (result.checked_at) result.checked_at = "then";
      assert.deepEqual(other, body);
    });
  }
});

test("the answers hold what the fixture says", async () => {
  const search = await get("/search", { titles: ["registered nurse", "nurse"], states: ["CA"], days: 30 });
  assert.equal(search.body.counts.matches, 8);
  assert.deepEqual(search.body.counts.by_title, [{ title: "registered nurse", matches: 4 }, { title: "nurse", matches: 8 }]);

  const employers = await get("/employers", { titles: ["machinist"], states: ["OH", "TX"], days: 30 });
  assert.deepEqual(employers.body.employers.map((one: any) => [one.name, one.state, one.matching_jobs]),
    [["Acme Widgets", "OH", 3], ["Acme Widgets", "TX", 2]]);

  const recipes = await get("/recipes", { titles: ["cashier"], place: { state: "OH" } });
  assert.deepEqual(recipes.body.recipes.map((one: any) => one.site),
    ["LinkedIn", "Indeed", "Google Jobs", "USAJOBS", "State job bank"]);

  await withNetwork([], async () => {
    const check = await get("/check", { urls: [POSTING] });
    assert.equal(check.body.results[0].status, "open");
    assert.equal(check.body.results[0].posted, "2026-12-20T10:00Z");
  });
});

test("check_jobs identifies itself with the site's own address", async () => {
  const agents: (string | null)[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    agents.push(new Headers(init.headers).get("user-agent"));
    return new Response("", { status: 404 });
  }) as typeof fetch;
  try {
    await get("/check", { urls: [POSTING] });
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(agents, Array(2).fill("us-jobs-router/1 (+https://router.test)"));
});

test("old source data is said in every answer", async () => {
  const env = makeEnv({ ROUTER_FIXED_NOW: "2027-01-02T08:00:00Z" });
  const { body } = await get("/recipes", { titles: ["cashier"] }, env);
  assert.match(body.stale_warning, /2026-12-29, 4 days ago/);
});

test("each error code has its status", async () => {
  const many = ["alpha bravo charlie delta echo foxtrot golf hotel", "india juliet kilo lima mike november oscar papa",
    "quebec romeo sierra tango uniform victor whiskey xray"];
  const broken = makeEnv({ ASSETS: { fetch: async () => new Response("no", { status: 404 }) } });
  for (const [input, status, code, env] of [
    [{ titles: ["nurse"] }, 400, "bad_input", makeEnv()],
    [{ titles: ["nurse"], states: ["CA"], resume: "x" }, 400, "bad_input", makeEnv()],
    [{ titles: many, states: ["CA", "OH", "TX"] }, 422, "split_request", makeEnv()],
    [{ titles: ["nurse"], states: ["CA"], cursor: "20200101T000000-000000000000.0.1" }, 409, "index_changed", makeEnv()],
    [{ titles: ["nurse"], states: ["CA"] }, 503, "unavailable", broken],
  ] as const) {
    const { response, body } = await get("/search", input, env);
    assert.equal(response.status, status, code);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(body), ["error"]);
    assert.deepEqual(Object.keys(body.error), ["code", "message", "next_step"]);
    assert.equal(body.error.code, code);
  }
});

test("paths, methods and the q parameter", async () => {
  const q = encodeURIComponent('{"titles":["cashier"]}');
  for (const [path, method, status] of [
    ["/nothing", "GET", 404], ["/search/", "GET", 404], ["/constructor", "GET", 404],
    ["/titles", "POST", 405], ["/titles", "HEAD", 405],
    ["/titles", "GET", 400],
    ["/titles?q=%7Bnope", "GET", 400],
    [`/titles?q=${q}&extra=1`, "GET", 400],
    [`/titles?q=${q}&q=${q}`, "GET", 400],
    [`/titles?q=${q}`, "GET", 200],
  ] as const) {
    assert.equal((await send(path, makeEnv(), { method })).status, status, `${method} ${path}`);
  }
  assert.equal((await send("/titles", makeEnv(), { method: "POST" })).headers.get("allow"), "GET, OPTIONS");
});

test("a request body and q of 8192 bytes are taken, and one byte more is not", async () => {
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  const body = (size: number) => ping + " ".repeat(size - ping.length);
  assert.equal((await send("/mcp", makeEnv(), { method: "POST", body: body(8192) })).status, 200);
  const over = await send("/mcp", makeEnv(), { method: "POST", body: body(8193) });
  assert.equal(over.status, 413);
  assert.equal(((await over.json()) as any).error.data.code, "bad_input");

  const input = '{"titles":["cashier"]}';
  const q = (size: number) => `/titles?q=${encodeURIComponent(input + " ".repeat(size - input.length))}`;
  assert.equal((await send(q(8192))).status, 200);
  assert.equal((await send(q(8193))).status, 413);
});

test("a body over the limit is not read to the end", async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => (pulled++, controller.enqueue(new Uint8Array(1024))) });
  const response = await send("/mcp", makeEnv(), { method: "POST", body: endless, duplex: "half" } as RequestInit);
  assert.equal(response.status, 413);
  assert.ok(pulled < 20, `read ${pulled} KB`);
});

test("input limits reach callers: at the limit taken, one over refused", async () => {
  const base = { titles: ["nurse"], states: ["CA"] };
  const near = { town: "Dayton", state: "OH" };
  const words = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `w${from + i}`).join(" ");
  const nurses = (n: number) => Array(n).fill("nurse");
  for (const [path, at, over] of [
    ["/search", { ...base, titles: ["a".repeat(80)] }, { ...base, titles: ["a".repeat(81)] }],
    ["/search", { ...base, titles: nurses(6) }, { ...base, titles: nurses(7) }],
    ["/search", { ...base, titles: [words(8)] }, { ...base, titles: [words(9)] }],
    ["/search", { ...base, titles: [words(8), words(8, 8), words(8, 16)] }, { ...base, titles: [words(8), words(8, 8), words(8, 16), "more"] }],
    ["/search", { ...base, states: ["CA", "FL", "NY"] }, { ...base, states: ["CA", "FL", "NY", "ID"] }],
    ["/search", { ...base, states: ["OH"], near: { ...near, miles: 100 } }, { ...base, states: ["OH"], near: { ...near, miles: 101 } }],
    ["/search", { ...base, days: 30 }, { ...base, days: 31 }],
    ["/search", { ...base, limit: 40 }, { ...base, limit: 41 }],
    ["/search", { ...base, max_per_employer: 40 }, { ...base, max_per_employer: 41 }],
    ["/search", { ...base, exclude_title_words: Array(6).fill("senior") }, { ...base, exclude_title_words: Array(7).fill("senior") }],
    ["/employers", { ...base, limit: 15 }, { ...base, limit: 16 }],
    ["/check", { urls: Array(6).fill("https://example.com/a") }, { urls: Array(7).fill("https://example.com/a") }],
  ] as const) {
    // 24 different words is inside the input limit, though the size rule may still ask for a split.
    const taken = (await get(path, at)).body.error?.code;
    assert.ok(taken === undefined || taken === "split_request", `${path} ${JSON.stringify(at)}: ${taken}`);
    assert.equal((await get(path, over)).body.error?.code, "bad_input", `${path} ${JSON.stringify(over)}`);
  }
});

test("the caller limit is charged once, by address alone, before anything is read", async () => {
  for (const [path, init] of [
    [link("/search", { titles: ["nurse"], states: ["CA"] }), {}],
    ["/mcp", { method: "POST", body: mcpBody("related_titles", { titles: ["cashier"] }) }],
    ["/nothing", {}],
  ] as const) {
    const log: string[] = [];
    await send(path, makeEnv({}, log), { ...init, headers: { "cf-connecting-ip": "203.0.113.9" } });
    assert.equal(log[0], "callers 203.0.113.9");
    assert.equal(log.filter((entry) => entry.startsWith("callers")).length, 1);
  }

  const log: string[] = [];
  const refusing = makeEnv({ CALLERS: { limit: async () => ({ success: false }) } }, log);
  for (const [path, init] of [[link("/titles", { titles: ["cashier"] }), {}], ["/mcp", { method: "POST", body: "{}" }]] as const) {
    const response = await send(path, refusing, init);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
    const body = await response.json() as any;
    assert.equal((path === "/mcp" ? body.error.data : body.error).code, "unavailable");
  }
  assert.deepEqual(log, []);
});

test("a failing limiter is unavailable, and nothing is written to the console", async () => {
  const written: unknown[] = [];
  const original = { ...console };
  for (const name of ["log", "info", "warn", "error", "debug"] as const) console[name] = (...all: unknown[]) => void written.push(all);
  try {
    const env = makeEnv({ CALLERS: { limit: async () => { throw new Error("secret detail"); } } });
    const response = await send(link("/titles", { titles: ["cashier"] }), env);
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /secret/);
    await get("/search", { titles: ["nurse"], states: ["CA"] });
    await get("/search", { titles: ["nurse"] });
  } finally {
    Object.assign(console, original);
  }
  assert.deepEqual(written, []);
});

test("the largest search stays within 46 requests", async () => {
  // Words chosen to fill 8 buckets: 3 places x (1 column file + 8 word files) = 27 of the 29 index files allowed.
  const chosen = new Map<number, string>();
  for (let i = 0; chosen.size < 8; i++) {
    const word = `nurse${i}`;
    assert.deepEqual(wordsOf(word), [word]);
    chosen.set(hash(word) % 16, word);
  }
  const log: string[] = [];
  const input = { titles: [...chosen.values()], states: ["CA", "OH", "TX"] };
  // Six titles at most, so two of them carry two words.
  input.titles.splice(0, 4, `${input.titles[0]} ${input.titles[1]}`, `${input.titles[2]} ${input.titles[3]}`);
  const { response } = await get("/search", input, makeEnv({}, log));
  assert.equal(response.status, 200);
  assert.equal(log.filter((entry) => /^asset [cw]\//.test(entry)).length, 27);
  assert.equal(log.length, 1 + 1 + 27); // limiter, meta.json, index files; nothing matches, so no row file

  log.length = 0;
  const wide = await get("/search", { titles: ["nurse", "operator", "cashier", "welder"], states: ["CA", "OH", "TX"], days: 30, limit: 40, max_per_employer: 40 },
    makeEnv({}, log));
  assert.equal(wide.body.jobs.length, 40);
  assert.ok(log.length <= 46, `${log.length} requests`);
});

test("check_jobs of six sites makes 44 requests of every kind", async () => {
  const log: string[] = [];
  const stored = new Map<string, string>();
  const scope = globalThis as { caches?: unknown };
  const before = scope.caches;
  scope.caches = {
    default: {
      async match(key: string) {
        log.push("cache match");
        const value = stored.get(key);
        return value === undefined ? undefined : new Response(value);
      },
      async put(key: string, response: Response) {
        log.push("cache put");
        stored.set(key, await response.text());
      },
    },
  };
  try {
    const urls = [
      POSTING,
      "https://jobs.lever.co/acme/aaaa",
      "https://jobs.ashbyhq.com/acme/bbbb",
      "https://recruiting.paylocity.com/Recruiting/Jobs/Details/12345",
      "https://one.wd1.myworkdayjobs.com/careers/job/a/b_1",
      "https://two.wd5.myworkdayjobs.com/careers/job/a/b_2",
    ];
    const { body } = await withNetwork(log, () => get("/check", { urls }, makeEnv({}, log)));
    assert.deepEqual(body.results.map((result: any) => result.status), Array(6).fill("open"));
  } finally {
    scope.caches = before;
  }
  // 1 meta.json, 7 limiters, 6 robots, 6 postings, and 6 reads and 6 writes each of the status and host caches.
  assert.equal(log.length, 1 + 7 + 6 + 6 + 24, log.join("\n"));
});

test("with a fixed time the live check still paces itself by real time, and judges deadlines by the fixed one", async () => {
  const start = Date.parse("2026-12-29T12:00:00Z");
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
  const original = globalThis.fetch;
  const lever: [string, number, number][] = [];
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input);
    if (url.hostname !== "api.lever.co") {
      if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
      return Response.json({ id: 101, title: "Welder", application_deadline: "2027-01-10" });
    }
    const asked = Date.now() - start;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    lever.push([url.pathname, asked, Date.now() - start]);
    if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
    return Response.json({ id: url.pathname.split("/").at(-1), text: "Welder" });
  }) as typeof fetch;
  try {
    const urls = ["https://jobs.lever.co/acme/aaaa", "https://jobs.lever.co/acme/bbbb", POSTING];
    // Past the Greenhouse deadline by the fixed time, well before it by real time.
    let body: any;
    const call = get("/check", { urls }, makeEnv({ ROUTER_FIXED_NOW: "2027-02-01T00:00:00Z" })).then((answer) => (body = answer.body));
    while (!body && Date.now() - start < 30_000) {
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      if (!body) mock.timers.tick(100);
    }
    await call;

    // robots.txt 0-3 s, 1 s apart, the first posting 4-7 s; by 8 s under a second of the 8.5 is left for the second.
    assert.deepEqual(lever, [["/robots.txt", 0, 3000], ["/v0/postings/acme/aaaa", 4000, 7000]]);
    assert.ok(Date.now() - start <= 8500, `${Date.now() - start} ms`);
    assert.deepEqual(body.results.map((one: any) => [one.status, one.reason]), [
      ["open", "the posting is live"], ["unknown", "busy, try again in a minute"], ["closed", "deadline passed"],
    ]);
    assert.equal(body.results[0].checked_at, "2026-12-29T12:00:04.000Z");
  } finally {
    globalThis.fetch = original;
    mock.timers.reset();
  }
});
