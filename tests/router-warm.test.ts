// The warm-up search at Worker start (contract section 7): alone, harmless when it fails, and invisible in answers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { findEmployers } from "../src/router/employers.ts";
import { parseInput } from "../src/router/input.ts";
import { searchJobs } from "../src/router/search.ts";
import { relatedTitles } from "../src/router/titles.ts";
import type { SearchResult } from "../src/router/types.ts";
import { tinySearch, warmUp } from "../src/router/warm.ts";
import type { Env } from "../src/router/worker.ts";

const NOW = "2026-12-29T08:00:00Z"; // the fixture's build time
const allowed = { limit: async () => ({ success: true }) };

const fixtureFile = (path: string) => new Uint8Array(readFileSync(new URL(`./fixtures/router/index/${path}`, import.meta.url)));

function makeEnv(read: string[]): Env {
  const ASSETS = {
    async fetch(url: string) {
      const path = new URL(url).pathname.slice(1);
      read.push(path);
      return new Response(fixtureFile(path));
    },
  };
  return { ASSETS, HOSTS: allowed, LEVER: allowed, CALLERS: allowed, ROUTER_FIXED_NOW: NOW };
}

/** Loads worker.ts afresh, as a new isolate does, and returns the made-up answers its warm-up produced meanwhile. */
async function startWorker(name: string, whenAnswered: () => void = () => {}) {
  const answers: string[] = [];
  const stringify = JSON.stringify;
  const spy = mock.method(JSON, "stringify", (...args: Parameters<typeof JSON.stringify>) => {
    const text = stringify(...args);
    if (text?.startsWith('{"jobs":[{"title":"Warm Baker"')) {
      answers.push(text);
      whenAnswered();
    }
    return text;
  });
  try {
    const { default: worker } = (await import(`../src/router/worker.ts?${name}`)) as typeof import("../src/router/worker.ts");
    return { worker, answers };
  } finally {
    spy.mock.restore();
  }
}

const SEARCH = { titles: ["welder", "registered nurse"], states: ["OH", "CA"], near: { town: "Dayton", state: "OH" }, type: "full", exclude_title_words: ["lead"] };
const EMPLOYERS = { titles: ["machinist"], states: ["OH", "TX"] };
const TITLES = { titles: ["registered nurse"] };
const url = (path: string, input: object) => `https://router.test${path}?q=${encodeURIComponent(JSON.stringify(input))}`;

test("the warm-up search finds its made-up jobs, so it goes all the way through", async () => {
  const answer = JSON.parse(await tinySearch()) as SearchResult;
  assert.deepEqual(answer.jobs.map((job) => [job.title, job.type]), [["Warm Baker", "full"], ["Warm Baker Helper", "full"]]);
  assert.equal(answer.counts.matches, 2, "the manager is excluded");
  assert.deepEqual(answer.jobs[0]!.details, { pay: "not checked", location: "stated", duties: "not stated" });
  assert.equal(answer.next_cursor, null);
});

test("it uses nothing that Cloudflare forbids or stops outside a request", async () => {
  const used: string[] = [];
  const nextTurn = setImmediate;
  const watch = (holder: object, name: string) =>
    mock.method(holder as Record<string, () => unknown>, name, () => {
      used.push(name);
      throw new Error(`${name} is not allowed at start`);
    });
  const watched = [
    watch(globalThis, "fetch"), watch(globalThis, "setTimeout"), watch(globalThis, "setInterval"), watch(globalThis, "setImmediate"),
    watch(Math, "random"), watch(crypto, "getRandomValues"), watch(crypto, "randomUUID"), watch(Date, "now"),
  ];
  let answer: string;
  let later = false;
  try {
    const running = tinySearch();
    nextTurn(() => (later = true));
    answer = await running;
  } finally {
    for (const one of watched) one.mock.restore();
  }
  assert.deepEqual(used, []);
  assert.equal(later, false, "it ends without waiting for anything outside");
  assert.equal(answer, await tinySearch(), "the time of day does not matter");
});

test("the Worker warms up once when it loads, and no answer shows it", async () => {
  // Before the Worker loads, nothing in this process has served from this reader.
  const assets = { read: async (path: string) => fixtureFile(path).buffer };
  const ctx = () => ({ assets: { ...assets }, clock: { now: () => Date.parse(NOW) } });
  const cold = [
    await searchJobs(parseInput("search_jobs", SEARCH), ctx()),
    await findEmployers(parseInput("find_employers", EMPLOYERS), ctx()),
    await relatedTitles(parseInput("related_titles", TITLES), ctx()),
  ].map((answer) => JSON.stringify(answer));

  const { worker, answers } = await startWorker("once");
  assert.equal(answers.length, 1);

  const read: string[] = [];
  const env = makeEnv(read);
  const warm: string[] = [];
  for (const [path, input] of [["/search", SEARCH], ["/employers", EMPLOYERS], ["/titles", TITLES]] as const) {
    const response = await worker.fetch(new Request(url(path, input)), env);
    assert.equal(response.status, 200);
    warm.push(await response.text());
  }
  assert.deepEqual(warm, cold);
  assert.equal(read[0], "meta.json", "the first call reads the real meta.json");
  assert.equal(read.filter((path) => path === "meta.json").length, 1);
});

test("a failure in the warm-up is ignored and the Worker serves", async () => {
  await warmUp(() => Promise.reject(new Error("late")));
  await warmUp(() => {
    throw new Error("at once");
  });

  let failed = 0;
  const { worker } = await startWorker("fails", () => {
    failed++;
    throw new Error("the warm-up breaks");
  });
  assert.equal(failed, 1);
  const response = await worker.fetch(new Request(url("/search", SEARCH)), makeEnv([]));
  assert.equal(response.status, 200);
  assert.ok(((await response.json()) as SearchResult).counts.matches > 0);
});
