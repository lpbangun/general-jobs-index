#!/usr/bin/env node
// CPU time and file reads of the router's searches on a real build. Local files only, no network.
//   node scripts/router/bench.mjs --dir dist-router/builds/NAME [--runs 40] [--only TEXT]
// "first" is one call in a fresh process, "warm" the calls after it. Both leave out reading the files, which
// Cloudflare does not count as CPU. CPU is of all threads, so V8's own compiling and clean-up threads are included;
// "first wall" is the time on the clock. It is Node, not workerd, so it is a guide only.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

const search = (name, titles, states, more = {}) => ({ name, tool: "search_jobs", input: { titles, states, ...more } });
const employers = (name, titles, states, more = {}) => ({ name, tool: "find_employers", input: { titles, states, ...more } });

const CASES = [
  search("forklift Dayton 25 mi", ["forklift operator", "warehouse associate", "material handler"], ["OH"], { near: { town: "Dayton", state: "OH" }, type: "full" }),
  search("nurse Columbus", ["registered nurse", "rn"], ["OH"], { near: { town: "Columbus", state: "OH", miles: 30 }, days: 7 }),
  search("cashier part time Tampa", ["cashier", "retail associate"], ["FL"], { near: { town: "Tampa", state: "FL" }, type: "part", type_strict: true }),
  search("graphic designer IL + remote", ["graphic designer", "visual designer", "production artist"], ["IL", "REMOTE"]),
  search("software engineer CA", ["software engineer", "backend engineer"], ["CA"], { exclude_title_words: ["senior", "staff", "principal", "manager"] }),
  search("software engineer CA + TX", ["software engineer"], ["CA", "TX"], { days: 7 }),
  search("data analyst remote", ["data analyst", "business analyst", "reporting analyst"], ["REMOTE"], { days: 30 }),
  search("customer support remote", ["customer support", "customer service representative"], ["REMOTE"]),
  search("electrician TX", ["electrician", "electrical technician"], ["TX"], { near: { town: "Houston", state: "TX", miles: 50 } }),
  search("truck driver 3 states", ["truck driver", "cdl driver"], ["GA", "AL", "TN"]),
  search("teacher NY", ["teacher", "teaching assistant"], ["NY"], { near: { town: "Brooklyn", state: "NY", miles: 15 } }),
  search("line cook Chicago", ["line cook", "prep cook", "cook"], ["IL"], { near: { town: "Chicago", state: "IL" }, max_per_employer: 1 }),
  search("welder PA + OH", ["welder", "fabricator"], ["PA", "OH"], { days: 30 }),
  search("medical assistant AZ", ["medical assistant"], ["AZ"], { near: { town: "Phoenix", state: "AZ", miles: 40 } }),
  search("accountant MA", ["accountant", "staff accountant", "bookkeeper"], ["MA"], { limit: 40 }),
  search("intern CA", ["marketing intern", "design intern"], ["CA"], { type: "intern", days: 30 }),
  search("security guard NV", ["security guard", "security officer"], ["NV"]),
  search("pharmacy technician NC", ["pharmacy technician"], ["NC", "SC", "VA"]),
  search("project manager DC area", ["project manager", "program manager"], ["DC", "MD", "VA"], { near: { town: "Washington", state: "DC", miles: 20 } }),
  search("rare title WY", ["wind turbine technician"], ["WY", "MT", "ND"], { days: 30 }),
  search("no such title", ["zeppelin upholsterer"], ["CA"]),
  search("sales manager FL, cap 40", ["sales manager"], ["FL"], { max_per_employer: 40, limit: 40 }),
  search("caregiver WA + OR", ["caregiver", "home health aide", "personal care aide"], ["WA", "OR"]),
  search("social worker CO", ["social worker", "case manager"], ["CO"], { days: 3 }),
  search("unknown state driver", ["delivery driver"], ["UNKNOWN", "REMOTE"]),
  employers("employers: machinist OH", ["machinist", "cnc machinist"], ["OH"]),
  employers("employers: nurse TX near", ["registered nurse"], ["TX"], { near: { town: "Dallas", state: "TX" }, limit: 15 }),
  { name: "related: 3 titles", tool: "related_titles", input: { titles: ["registered nurse", "warehouse associate", "data analyst"] } },
  // The heaviest accepted: most rows, most index files, commonest words, longest input, 100 mile radius.
  search("HEAVY common singles CA + TX", ["manager", "sales", "associate", "engineer", "nurse", "assistant"], ["CA", "TX"], { days: 30, limit: 40, max_per_employer: 1 }),
  search("HEAVY common singles CA + TX + IA", ["manager", "sales", "associate", "nurse", "technician"], ["CA", "TX", "IA"], { days: 30, limit: 40, max_per_employer: 1 }),
  search("HEAVY pairs + near CA + TX", ["store manager", "sales associate", "assistant manager", "service technician", "customer service representative", "registered nurse"], ["CA", "TX"], { days: 30, limit: 40, max_per_employer: 1, near: { town: "Los Angeles", state: "CA", miles: 100 } }),
  search("HEAVY 24 words CA", [
    "senior sales account manager west region", "assistant store manager retail operation part time", "registered nurse rn night shift medical",
    "software engineer ii full stack", "customer",
  ], ["CA"], { days: 30, limit: 40, exclude_title_words: ["director", "intern", "lead", "principal", "travel", "supervisor"] }),
  search("HEAVY excluded words CA + TX", ["manager", "sales", "associate", "engineer"], ["CA", "TX"], { days: 30, limit: 40, max_per_employer: 1, exclude_title_words: ["nurse", "senior", "assistant", "service", "lead", "technician"] }),
  employers("HEAVY employers CA + TX", ["manager", "sales", "associate", "engineer", "nurse", "assistant"], ["CA", "TX"], { days: 30, limit: 15 }),
  { name: "HEAVY related: 6 titles", tool: "related_titles", input: { titles: ["registered nurse", "warehouse associate", "data analyst", "cashier", "software engineer", "electrician"] } },
];

const option = (name, standard) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? standard : process.argv[at + 1];
};
const dir = option("dir");
if (!dir) {
  console.error("usage: node scripts/router/bench.mjs --dir BUILD [--runs 40] [--only TEXT]");
  process.exit(2);
}
const runs = Number(option("runs", "40"));
const cpu = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

async function measure({ tool, input }) {
  const load = (file) => tsImport(`../../src/router/${file}.ts`, import.meta.url);
  const [{ parseInput }, { searchJobs }, { findEmployers }, { relatedTitles }] = await Promise.all(["input", "search", "employers", "titles"].map(load));
  const run = { search_jobs: searchJobs, find_employers: findEmployers, related_titles: relatedTitles }[tool];
  const built = Date.parse(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).built_at);
  const clock = { now: () => built + 3_600_000 };
  let reading = 0;
  let waiting = 0;
  let bytes = 0;
  const once = async () => {
    // a new reader each time, so that meta.json is read and checked in every run
    const assets = {
      async read(path) {
        const start = cpu();
        const began = performance.now();
        const file = readFileSync(join(dir, path));
        const copy = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
        bytes += copy.byteLength;
        reading += cpu() - start;
        waiting += performance.now() - began;
        return copy;
      },
    };
    const reads = { meta: 0, index: 0, rows: 0 };
    reading = waiting = bytes = 0;
    const start = cpu();
    const began = performance.now();
    const text = JSON.stringify(await run(parseInput(tool, input), { assets, clock, reads }));
    return { ms: cpu() - start - reading, wall: performance.now() - began - waiting, reads, bytes, result: JSON.parse(text) };
  };
  const first = await once();
  const warm = [];
  for (let i = 0; i < runs; i++) warm.push((await once()).ms);
  warm.sort((a, b) => a - b);
  const { result } = first;
  return {
    reads: `${first.reads.index}+${first.reads.rows}`, mb: first.bytes / 1e6, matches: result.counts?.matches ?? "",
    shown: (result.jobs ?? result.employers ?? result.titles).length, first: first.ms, wall: first.wall, p50: warm[runs >> 1], max: warm[runs - 1],
  };
}

if (process.argv.includes("--child")) {
  console.log(JSON.stringify(await measure(CASES[Number(option("child"))])));
} else {
  const FRESH = 5; // processes per case; the middle first call is shown, and the slowest
  const table = [];
  CASES.forEach((one, i) => {
    if (!one.name.includes(option("only", ""))) return;
    const results = Array.from({ length: FRESH }, () =>
      JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--dir", dir, "--runs", String(runs), "--child", String(i)], { encoding: "utf8" })),
    ).sort((a, b) => a.first - b.first);
    const middle = results[FRESH >> 1];
    table.push({
      search: one.name, "index+row files": middle.reads, MB: middle.mb.toFixed(1), matches: middle.matches, shown: middle.shown,
      "first p50": middle.first.toFixed(1), "first max": results[FRESH - 1].first.toFixed(1),
      "first wall p50": results.map((r) => r.wall).sort((a, b) => a - b)[FRESH >> 1].toFixed(1),
      "warm p50": middle.p50.toFixed(1), "warm max": Math.max(...results.map((r) => r.max)).toFixed(1),
    });
  });
  console.table(table);
}
