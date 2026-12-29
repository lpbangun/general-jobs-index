#!/usr/bin/env node
// Run by hand; uses the network. Checks the addresses in a file (one per line) through the real live check,
// at most one request a second, and prints a table.
//   node scripts/router/probe-live.mjs --site https://the.site.address urls.txt
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { tsImport } from "tsx/esm/api";

const { checkJobs, createCache, sleep } = await tsImport("../../src/router/check.ts", import.meta.url);
const { parsePosting } = await tsImport("../../src/router/urls.ts", import.meta.url);

const { values: { site }, positionals: [file] } = parseArgs({ options: { site: { type: "string" } }, allowPositionals: true });
// Sites are told who is asking and where to read about it (contract section 4).
if (!file || !site || !/^https:\/\/[^\s()]+$/.test(site)) {
  console.error("usage: node scripts/router/probe-live.mjs --site https://<site address> <file of urls>");
  process.exit(2);
}
const urls = readFileSync(file, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);

const clock = { now: () => Date.now() };
const log = [];
let queue = Promise.resolve();
let lastStart = 0;
const paced = async (url, init) => {
  const turn = queue.then(async () => {
    await sleep(Math.max(0, lastStart + 1000 - Date.now()));
    lastStart = Date.now();
  });
  queue = turn;
  await turn;
  const response = await fetch(url, init);
  log.push(`${response.status} ${url}`);
  return response;
};

// The Worker's two bindings: 2 per 10 seconds a host, and 1 per 10 seconds for Lever.
const limiter = (count) => {
  const seen = new Map();
  return {
    async limit({ key }) {
      const recent = (seen.get(key) ?? []).filter((at) => Date.now() - at < 10_000);
      const success = recent.length < count;
      if (success) recent.push(Date.now());
      seen.set(key, recent);
      return { success };
    },
  };
};

const deps = {
  fetch: paced, clock, timer: clock, sleep, hostLimiter: limiter(2), leverLimiter: limiter(1),
  cache: createCache(site, clock, undefined),
  userAgent: `us-jobs-router/1 (+${site})`,
};

// Wait here, outside the check, until the host's limiter would accept the call.
const charged = new Map();
console.log(["status", "posted", "closes", "reason", "title", "url"].join("\t"));
for (const url of urls) {
  const posting = parsePosting(url);
  if (!("refused" in posting)) {
    const gap = posting.pacingKey === "api.lever.co" ? 10_200 : 5_200;
    await sleep(Math.max(0, (charged.get(posting.pacingKey) ?? 0) + gap - Date.now()));
    charged.set(posting.pacingKey, Date.now());
  }
  const [result] = await checkJobs([url], deps);
  console.log([result.status, result.posted ?? "-", result.closes ?? "-", result.reason, (result.title ?? "-").slice(0, 60), url].join("\t"));
}
console.error(`\n${log.length} requests\n${log.join("\n")}`);
