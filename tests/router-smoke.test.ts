// The after-deploy check, run against the Worker over the fixture index through a fake fetch. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import worker, { type Env } from "../src/router/worker.ts";

const { smoke } = await import(new URL("../scripts/router/smoke.mjs", import.meta.url).href);

const NOW = "2026-12-29T08:00:00Z"; // the fixture's build time
const BUILD_ID: string = JSON.parse(readFileSync(new URL("./fixtures/router/index/meta.json", import.meta.url), "utf8")).build_id;
const ROUTED = ["/mcp", "/search", "/employers", "/recipes", "/titles", "/check"]; // run_worker_first
const STATIC: Record<string, string> = {
  "/": "../scripts/router/static/index.html",
  "/llms.txt": "../scripts/router/static/llms.txt",
  "/skill.md": "../skills/us-jobs/SKILL.md",
};

function file(path: string): Response {
  try {
    return new Response(new Uint8Array(readFileSync(new URL(STATIC[path] ?? `./fixtures/router/index${path}`, import.meta.url))));
  } catch {
    return new Response("not found", { status: 404 });
  }
}

type Spoil = (path: string, body: any) => void;

/** The deployed site: static files, and the Worker on its own paths. `spoil` may damage a JSON answer. */
function site(now = NOW, spoil?: Spoil, asset: (path: string) => Response = file) {
  const allow = { limit: async () => ({ success: true }) };
  const env: Env = {
    ASSETS: { fetch: async (url) => asset(new URL(url).pathname) },
    HOSTS: allow, LEVER: allow, CALLERS: allow, ROUTER_FIXED_NOW: now,
  };
  return async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (!ROUTED.includes(path)) return asset(path);
    const response = await worker.fetch(new Request(url, init), env);
    if (!spoil) return response;
    const body = await response.json();
    spoil(path, body);
    return Response.json(body, { status: response.status });
  };
}

async function run(send: ReturnType<typeof site>, options: { buildId?: string; now?: string } = {}) {
  const lines: string[] = [];
  await smoke({
    url: "https://router.test/", buildId: options.buildId ?? BUILD_ID, send,
    now: Date.parse(options.now ?? NOW), pause: async () => {}, log: (line: string) => lines.push(line),
  });
  return lines;
}

test("a healthy index passes, and needs no nurse in its largest state", async () => {
  const send = site();
  // TX is the fixture's largest state and has no nursing job.
  const nurses = await (await send(`https://router.test/search?q=${encodeURIComponent('{"titles":["nurse"],"states":["TX"],"days":30}')}`)).json() as any;
  assert.equal(nurses.counts.matches, 0);
  assert.deepEqual(await run(send), []);
});

test("another build than the expected one fails", async () => {
  await assert.rejects(run(site(), { buildId: "20200101T000000-000000000000" }), /another build/);
});

test("a search or employers call that wrongly returns nothing fails", async () => {
  const noJobs = site(NOW, (path, body) => {
    if (path === "/search") Object.assign(body, { jobs: [], counts: { ...body.counts, matches: 0 } });
  });
  await assert.rejects(run(noJobs), /found no job/);
  const noEmployers = site(NOW, (path, body) => {
    if (path === "/employers") body.employers = [];
  });
  await assert.rejects(run(noEmployers), /no employer/);
});

test("with no job of the last 20 days only the shape is checked, and it says so", async () => {
  const later = "2027-01-25T08:00:00Z";
  assert.deepEqual(await run(site(later), { now: later }),
    ["no job of the last 20 days found in TX: only the shape of the answers is checked"]);
});

/** The fixture index with every partition but `kept` emptied. */
function only(...kept: string[]) {
  const meta = JSON.parse(readFileSync(new URL("./fixtures/router/index/meta.json", import.meta.url), "utf8"));
  for (const place of Object.keys(meta.partitions)) if (!kept.includes(place)) meta.partitions[place] = 0;
  // meta.rows stays: employer numbers in the column files go up to the whole build's.
  return (path: string) => {
    if (path === "/meta.json") return Response.json(meta);
    const [, kind, place] = /^\/([cwr])\/([A-Z]+)/.exec(path) ?? [];
    if (!place || kept.includes(place)) return file(path);
    // No rows and no towns, or no words.
    return kind === "r" ? new Response("not found", { status: 404 }) : new Response(new Uint8Array(8));
  };
}

test("an index with jobs only under REMOTE or UNKNOWN passes, and its search is still checked", async () => {
  for (const place of ["REMOTE", "UNKNOWN"]) {
    assert.deepEqual(await run(site(NOW, undefined, only(place))), [], place);
    const nothing = site(NOW, (path, body) => {
      if (path === "/search") Object.assign(body, { jobs: [], counts: { ...body.counts, matches: 0 } });
    }, only(place));
    await assert.rejects(run(nothing), new RegExp(`found no job for .* in ${place}`));
  }
});

test("an index with no jobs has only the shape checked, and it says so", async () => {
  const lines = await run(site(NOW, undefined, only()));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /only the shape of the answers is checked/);
});
