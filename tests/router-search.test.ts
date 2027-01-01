import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { common, loadMeta, type Context } from "../src/router/index-reader";
import { PARTITIONS, TOOLS, parseInput, type ToolName } from "../src/router/input";
import { searchJobs } from "../src/router/search";
import { milesBetween } from "../src/router/towns";
import { RouterError, type AssetReader, type ErrorCode, type SearchResult } from "../src/router/types";
import { checkHash, hash, wordsOf } from "../src/router/words";

const NOW = Date.parse("2026-12-29T08:00:00Z"); // the fixture's build time
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;

// --- helpers -----------------------------------------------------------------------------------------

type Files = Map<string, ArrayBuffer>;
type TestContext = Context & { assets: AssetReader & { paths: string[] }; reads: { meta: number; index: number; rows: number } };

const bufferOf = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer; // a copy: a Buffer shares its memory
const textBuffer = (text: string) => bufferOf(new TextEncoder().encode(text));

function context(read: (path: string) => ArrayBuffer | null, now = NOW): TestContext {
  const paths: string[] = [];
  return {
    assets: { paths, read: async (path) => (paths.push(path), read(path)) },
    clock: { now: () => now },
    reads: { meta: 0, index: 0, rows: 0 },
  };
}

function fixtureFile(path: string): ArrayBuffer | null {
  try {
    return bufferOf(readFileSync(new URL(`./fixtures/router/index/${path}`, import.meta.url)));
  } catch {
    return null;
  }
}

const fixture = (now = NOW) => context(fixtureFile, now);
const search = (input: object, ctx: Context) => searchJobs(parseInput("search_jobs", input), ctx);
const names = (result: SearchResult) => result.jobs.map((job) => job.url.replace("https://jobs.example.com/", ""));

const refusal = (code: ErrorCode, message = /./, next = /./) => (error: unknown) => {
  assert.ok(error instanceof RouterError, String(error));
  assert.equal(error.code, code);
  assert.match(error.message, message);
  assert.match(error.next_step, next);
  return true;
};

/** Follows next_cursor to the end. */
async function pages(input: object, ctx: Context): Promise<SearchResult[]> {
  const all: SearchResult[] = [];
  let cursor: string | null = null;
  do {
    const page: SearchResult = await search(cursor ? { ...input, cursor } : input, ctx);
    all.push(page);
    cursor = page.next_cursor;
    assert.ok(all.length < 500, "paging does not end");
  } while (cursor);
  return all;
}

interface Row { title: string; employer: number; group: number; minute: number; place?: number; flags?: number; facts?: unknown[] }
interface Town { key: string; lat: number; lon: number }

/** Writes a small index in memory. A job's url is `<partition>-<row number>`. */
function writeIndex(partitions: Record<string, Row[]>, towns: Record<string, Town[]> = {}, tail = "aaaaaaaaaaaa"): Files {
  const files: Files = new Map();
  for (const place of PARTITIONS) {
    const rows = partitions[place] ?? [];
    const known = towns[place] ?? [];
    const column = (values: ArrayLike<number> & Iterable<number>, Type: any) => Buffer.from(new Type(values).buffer);
    files.set(`c/${place}.bin`, bufferOf(Buffer.concat([
      column([rows.length, known.length], Uint32Array),
      column(known.map((t) => hash(t.key)), Uint32Array),
      column(known.map((t) => checkHash(t.key)), Uint32Array),
      column(known.flatMap((t) => [t.lat, t.lon]), Float32Array),
      column(rows.map((r) => r.employer), Uint32Array),
      column(rows.map((r) => r.group), Uint32Array),
      column(rows.map((r) => r.minute), Uint16Array),
      column(rows.map((r) => r.place ?? 0), Uint16Array),
      column(rows.map((r) => r.flags ?? 1), Uint8Array),
    ])));
    const lists = new Map<string, number[]>();
    rows.forEach((r, i) => {
      for (const word of new Set(wordsOf(r.title))) lists.set(word, [...(lists.get(word) ?? []), i]);
    });
    for (let bucket = 0; bucket < 16; bucket++) {
      const mine = [...lists].filter(([word]) => hash(word) % 16 === bucket).sort(([a], [b]) => hash(a) - hash(b) || checkHash(a) - checkHash(b));
      const offsets = [0];
      for (const [, list] of mine) offsets.push(offsets.at(-1)! + list.length);
      files.set(`w/${place}/${bucket}.bin`, bufferOf(column(
        [mine.length, ...mine.map(([w]) => hash(w)), ...mine.map(([w]) => checkHash(w)), ...offsets, ...mine.flatMap(([, l]) => l)], Uint32Array)));
    }
    for (let at = 0; at < rows.length; at += 200) {
      const records = rows.slice(at, at + 200).map((r, i) =>
        Buffer.from(JSON.stringify([r.title, `Employer ${r.employer}`, "", "2026-12-20", "", "test", `${place}-${at + i}`, 1, [], ...(r.facts ?? [null, 0, 0, 0, 0, 0, 0])])));
      const offsets = [0];
      for (const record of records) offsets.push(offsets.at(-1)! + record.length);
      files.set(`r/${place}/${at / 200}.bin`, bufferOf(Buffer.concat([column([records.length, ...offsets], Uint32Array), ...records])));
    }
  }
  const counts = Object.fromEntries(PARTITIONS.map((p) => [p, partitions[p]?.length ?? 0]));
  files.set("meta.json", textBuffer(JSON.stringify({
    build_id: `20261229T080000-${tail}`, built_at: "2026-12-29T08:00:00Z", source_snapshot_at: "2026-12-29T06:30:00Z",
    ledger_began: "2026-12-01T08:00:00Z", earlier_since: "2026-12-03T08:00:00Z", rows: Object.values(counts).reduce((a, b) => a + b, 0), partitions: counts, summary: "a", sources: [],
  })));
  return files;
}

const memory = (files: Files, now = NOW) => context((path) => files.get(path) ?? null, now);

/** The fixture with some fields of meta.json replaced. */
function withMeta(change: Record<string, unknown>, now = NOW): TestContext {
  const meta = { ...JSON.parse(new TextDecoder().decode(fixtureFile("meta.json")!)), ...change };
  return context((path) => (path === "meta.json" ? textBuffer(JSON.stringify(meta)) : fixtureFile(path)), now);
}

// --- input -------------------------------------------------------------------------------------------

test("tools: names, read-only marks and closed schemas", () => {
  assert.deepEqual(TOOLS.map((tool) => tool.name), ["search_jobs", "find_employers", "check_jobs", "search_recipes", "related_titles"]);
  for (const tool of TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(JSON.parse(JSON.stringify(tool)), tool, "goes through JSON unchanged");
  }
});

test("partitions are in the order of the build", async () => {
  assert.deepEqual([...PARTITIONS], Object.keys((await loadMeta(fixture())).partitions));
});

test("defaults", () => {
  assert.deepEqual(parseInput("search_jobs", { titles: ["nurse"], states: ["OH"], near: { town: "Dayton", state: "OH" } }), {
    titles: ["nurse"], states: ["OH"], near: { town: "Dayton", state: "OH", miles: 25 },
    days: 14, type_strict: false, exclude_title_words: [], max_per_employer: 3, limit: 25,
  });
  assert.deepEqual(parseInput("find_employers", { titles: ["nurse"], states: ["OH"] }), { titles: ["nurse"], states: ["OH"], days: 14, limit: 10 });
  assert.deepEqual(parseInput("search_recipes", { titles: ["nurse"], place: { state: "OH" } }), { titles: ["nurse"], place: { state: "OH" }, remote: false, days: 7 });
  assert.deepEqual(parseInput("check_jobs", { urls: ["x"] }), { urls: ["x"] });
  assert.deepEqual(parseInput("related_titles", { titles: ["nurse"] }), { titles: ["nurse"] });
});

test("input at each limit is accepted and just over it refused", () => {
  const ok = { titles: ["nurse"], states: ["OH"] };
  const place = { town: "Dayton", state: "OH" };
  const many = (count: number, text = "nurse") => Array.from({ length: count }, () => text);
  const words = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `w${from + i}`).join(" ");
  const accepted: [ToolName, object][] = [
    ["search_jobs", { ...ok, titles: many(6) }],
    ["search_jobs", { ...ok, titles: ["\u{1F600}".repeat(75) + "nurse"] }], // 80 characters, 155 UTF-16 units
    ["search_jobs", { ...ok, titles: [words(0, 8)] }],
    ["search_jobs", { ...ok, titles: [`${words(0, 8)} w0 w1`] }], // 8 different ones
    ["search_jobs", { ...ok, titles: [words(0, 8), words(8, 16), words(16, 24)] }],
    ["search_jobs", { ...ok, titles: [words(0, 8), words(8, 16), words(16, 24), words(0, 4)] }],
    ["search_jobs", { ...ok, states: ["OH", "REMOTE", "UNKNOWN"] }],
    ["search_jobs", { ...ok, days: 1, limit: 1, max_per_employer: 1 }],
    ["search_jobs", { ...ok, days: 30, limit: 40, max_per_employer: 40 }],
    ["search_jobs", { ...ok, near: { ...place, miles: 100 } }],
    ["search_jobs", { ...ok, near: { ...place, town: "a".repeat(80), miles: 0 } }],
    ["search_jobs", { ...ok, exclude_title_words: ["Managers", "a", "b", "c", "d", "e".repeat(80)] }],
    ["find_employers", { ...ok, limit: 15 }],
    ["check_jobs", { urls: many(6) }],
    ["related_titles", { titles: many(6) }],
  ];
  for (const [tool, input] of accepted) assert.doesNotThrow(() => parseInput(tool, input), JSON.stringify(input));

  const refused: [ToolName, unknown, RegExp][] = [
    ["search_jobs", { ...ok, titles: [] }, /titles must have 1 to 6/],
    ["search_jobs", { ...ok, titles: many(7) }, /titles must have 1 to 6/],
    ["search_jobs", { ...ok, titles: ["\u{1F600}".repeat(76) + "nurse"] }, /longer than 80/],
    ["search_jobs", { ...ok, titles: [words(0, 9)] }, /more than 8/],
    ["search_jobs", { ...ok, titles: [words(0, 8), words(8, 16), words(16, 24), "w24"] }, /more than 24/],
    ["search_jobs", { ...ok, titles: ["nurse", "the"] }, /titles\[1\] has no word/],
    ["search_jobs", { ...ok, titles: ["---"] }, /titles\[0\] has no word/],
    ["search_jobs", { ...ok, titles: [5] }, /titles\[0\] must be text/],
    ["search_jobs", { ...ok, titles: "nurse" }, /titles must be a list/],
    ["search_jobs", { states: ["OH"] }, /needs titles/],
    ["search_jobs", { titles: ["nurse"] }, /needs states/],
    ["search_jobs", { ...ok, states: [] }, /states must have 1 to 3/],
    ["search_jobs", { ...ok, states: ["OH", "TX", "CA", "FL"] }, /states must have 1 to 3/],
    ["search_jobs", { ...ok, states: ["Ohio"] }, /states\[0\] must be a two-letter/],
    ["search_jobs", { ...ok, states: ["OH", "OH"] }, /same entry twice/],
    ["search_jobs", { ...ok, days: 0 }, /days must be a whole number from 1 to 30/],
    ["search_jobs", { ...ok, days: 31 }, /days/],
    ["search_jobs", { ...ok, days: 1.5 }, /days/],
    ["search_jobs", { ...ok, days: "7" }, /days/],
    ["search_jobs", { ...ok, days: null }, /days/],
    ["search_jobs", { ...ok, days: Number.NaN }, /days/],
    ["search_jobs", { ...ok, limit: 41 }, /limit/],
    ["search_jobs", { ...ok, max_per_employer: 41 }, /max_per_employer/],
    ["search_jobs", { ...ok, max_per_employer: 0 }, /max_per_employer/],
    ["search_jobs", { ...ok, type: "casual" }, /type must be one of full, part/],
    ["search_jobs", { ...ok, type_strict: 1 }, /type_strict must be true or false/],
    ["search_jobs", { ...ok, near: { ...place, miles: 100.1 } }, /near\.miles/],
    ["search_jobs", { ...ok, near: { ...place, miles: -1 } }, /near\.miles/],
    ["search_jobs", { ...ok, near: { ...place, town: "a".repeat(81) } }, /near\.town is longer/],
    ["search_jobs", { ...ok, near: { ...place, town: "--" } }, /near\.town has no letters/],
    ["search_jobs", { ...ok, near: { town: "Austin", state: "TX" } }, /not in states/],
    ["search_jobs", { ...ok, near: { town: "Austin", state: "REMOTE" } }, /near\.state/],
    ["search_jobs", { ...ok, near: { ...place, zip: 1 } }, /near has an unknown field, "zip"/],
    ["search_jobs", { ...ok, near: [] }, /near must be an object/],
    ["search_jobs", { ...ok, exclude_title_words: many(7) }, /exclude_title_words must have at most 6/],
    ["search_jobs", { ...ok, exclude_title_words: ["senior engineer"] }, /exclude_title_words\[0\] must be exactly one word/],
    ["search_jobs", { ...ok, exclude_title_words: ["lead", "the"] }, /exclude_title_words\[1\] must be exactly one word/],
    ["search_jobs", { ...ok, exclude_title_words: ["e".repeat(81)] }, /longer than 80/],
    ["search_jobs", { ...ok, sort: "new" }, /unknown field, "sort"/],
    ["search_jobs", JSON.parse('{"titles":["nurse"],"states":["OH"],"__proto__":{}}'), /unknown field/],
    ["search_jobs", null, /input must be an object/],
    ["search_jobs", [], /input must be an object/],
    ["search_jobs", "nurse", /input must be an object/],
    ["find_employers", { ...ok, limit: 16 }, /limit/],
    ["find_employers", { ...ok, type: "full" }, /unknown field/],
    ["check_jobs", { urls: many(7) }, /urls must have 1 to 6/],
    ["check_jobs", { urls: [] }, /urls must have 1 to 6/],
    ["search_recipes", { titles: ["nurse"], place: { town: "Dayton" } }, /place needs state/],
    ["search_recipes", { titles: ["nurse"], place: { state: "REMOTE" } }, /place\.state/],
    ["related_titles", { titles: many(7) }, /titles must have 1 to 6/],
    ["delete_jobs" as ToolName, {}, /no tool of that name/],
  ];
  for (const [tool, input, message] of refused) assert.throws(() => parseInput(tool, input), refusal("bad_input", message), JSON.stringify(input));
});

// --- the fixture index -------------------------------------------------------------------------------

test("overlapping titles are each counted, and together once", async () => {
  const ctx = fixture();
  const result = await search({ titles: ["Nurses", "registered nurse", "nurse registered"], states: ["CA"] }, ctx);
  assert.deepEqual(result.counts, {
    matches: 8,
    by_title: [{ title: "Nurses", matches: 8 }, { title: "registered nurse", matches: 4 }, { title: "nurse registered", matches: 4 }],
    type_not_stated: 0, town_unknown: 0, state_unknown_in_index: 7,
  });
  assert.deepEqual(names(result), [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `nurse-${i}`));
  assert.equal(result.next_cursor, null);
  assert.deepEqual(result.held_back, []);
  assert.deepEqual(result.filters_not_applied, []);
  assert.equal(result.index_built_at, "2026-12-29T08:00:00Z");
  assert.equal(result.source_snapshot_at, "2026-12-29T06:30:00Z");
  assert.equal("stale_warning" in result, false);
  assert.deepEqual(result.not_covered.slice(0, 2), [
    "LinkedIn, Indeed and other sites were not searched; see search_recipes",
    "SmartRecruiters employers, and postings with no date that we cannot show to be new, are not in the index",
  ]);
  const contract = readFileSync(new URL("../docs/us-jobs-router/CONTRACT.md", import.meta.url), "utf8");
  assert.ok(contract.includes(`\`not_covered\` always contains: ${result.not_covered.slice(0, 2).map((text) => `"${text}"`).join(", ")}.`));
  assert.match(result.not_covered.join("\n"), /add REMOTE to states[^]*7 jobs [^]*add UNKNOWN to states/);
  // meta.json, the columns, one or two word files, one row file; nothing twice
  const buckets = new Set(["nurse", "registered"].map((word) => hash(word) % 16)).size;
  assert.deepEqual(ctx.reads, { meta: 1, index: 1 + buckets, rows: 1 });
  assert.equal(new Set(ctx.assets.paths).size, ctx.assets.paths.length);
});

test("type keeps jobs that state none, unless strict", async () => {
  const input = { titles: ["nurse"], states: ["CA"], type: "full" };
  const loose = await search(input, fixture());
  assert.equal(loose.counts.matches, 8);
  assert.equal(loose.counts.type_not_stated, 4); // nurses 2, 4, 6 and 8
  assert.equal(loose.jobs[1]!.type, "not stated");
  const strict = await search({ ...input, type_strict: true }, fixture());
  assert.deepEqual(names(strict), ["nurse-1", "nurse-3", "nurse-5", "nurse-7"]);
  assert.equal(strict.counts.type_not_stated, 0);
  assert.equal((await search({ ...input, type: "part" }, fixture())).counts.matches, 4);
});

test("every flag", async () => {
  const { jobs, counts } = await search({ titles: ["lab technician"], states: ["OH"] }, fixture());
  assert.equal(counts.matches, 12); // of 13; the re-dated one is 23 days old
  const of = (name: string) => jobs.find((job) => job.url.endsWith(`/flags-${name}`))!;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((i) => of(`type-${i}`).type),
    ["full", "part", "contract", "contract", "temporary", "intern", "not stated", "not stated"]);
  const set = (name: string) => (["remote", "hybrid", "date_only", "redated", "state_inferred"] as const).filter((flag) => of(name)[flag]);
  assert.deepEqual(set("type-1"), []);
  assert.deepEqual(set("remote"), ["remote"]);
  assert.deepEqual(set("hybrid"), ["hybrid"]);
  assert.deepEqual(set("onsite"), []);
  assert.deepEqual(set("date-only"), ["date_only"]);
  assert.equal(of("date-only").posted, "2026-12-20");
  assert.equal(of("type-2").posted, "2026-12-26T07:00Z");
  assert.equal((await search({ titles: ["lab technician"], states: ["OH"], days: 30 }, fixture())).counts.matches, 13);
  const clerk = await search({ titles: ["stock clerk"], states: ["OH"] }, fixture());
  assert.equal(clerk.jobs[0]!.state_inferred, true);
});

test("a re-dated job keeps its first date", async () => {
  const { jobs } = await search({ titles: ["lab technician"], states: ["OH"], days: 30 }, fixture());
  const job = jobs.at(-1)!;
  assert.equal(job.url, "https://jobs.example.com/flags-redated");
  assert.deepEqual([job.date, job.date_basis, job.posted], ["2026-12-05T09:30Z", "posted", "2026-12-05T09:30Z"]);
  assert.equal(job.redated, true);
});

test("each date says whether it is the employer's or when the posting was first seen", async () => {
  const input = { titles: ["ranch"], states: ["WY"], max_per_employer: 40 };
  const { jobs } = await search({ ...input, days: 30 }, fixture());
  assert.deepEqual(jobs.map((job) => [job.title, job.date, job.date_basis, job.posted, job.date_only, job.redated]), [
    ["Ranch Hand", "2026-12-27T15:20Z", "first_seen", null, false, false],
    ["Ranch Driver", "2026-12-22", "posted", "2026-12-22", true, false],
    ["Ranch Mechanic", "2026-12-18T21:15Z", "first_seen", "2026-12-20", false, false],
    ["Ranch Cook", "2026-12-12T06:30Z", "first_seen", "2026-12-28T09:00Z", false, true],
  ]);
  // the re-dated cook is not new, and the undated hand is
  assert.deepEqual(names(await search({ ...input, days: 2 }, fixture())), ["seen-undated"]);
  assert.deepEqual(names(await search({ ...input, days: 14 }, fixture())), ["seen-undated", "seen-same-day", "seen-two-days-before"]);
});

test("paging to the end has no gap and no repeat", async () => {
  const ctx = fixture();
  const all = await pages({ titles: ["forklift operator"], states: ["TX"], limit: 7, max_per_employer: 40, type: "full" }, ctx);
  assert.deepEqual(all.map((page) => page.jobs.length), [7, 7, 7, 7, 7, 7, 7, 7, 4]);
  assert.deepEqual(all.flatMap(names), Array.from({ length: 60 }, (_, i) => `paging-${String(i + 1).padStart(2, "0")}`));
  for (const page of all) {
    assert.equal(page.counts.matches, 60);
    assert.equal(page.counts.type_not_stated, 20);
    assert.deepEqual(page.held_back, []);
  }
  assert.match(all[0]!.next_step, /53 jobs left.*next_cursor/);
  assert.doesNotMatch(all.at(-1)!.next_step, /next_cursor/);
  assert.equal(ctx.reads.meta, 1);
});

test("the employer cap skips and says so", async () => {
  const one = await search({ titles: ["forklift operator"], states: ["TX"], limit: 40, max_per_employer: 1 }, fixture());
  assert.equal(one.jobs.length, 30);
  assert.equal(one.next_cursor, null);
  assert.deepEqual(one.held_back, Array.from({ length: 10 }, (_, i) => ({ employer: `Paging Freight ${String(i + 1).padStart(2, "0")}`, count: 1 })));

  const cashiers = await search({ titles: ["cashier"], states: ["OH"] }, fixture());
  assert.equal(cashiers.counts.matches, 31);
  assert.deepEqual(cashiers.jobs.map((job) => job.employer), [...Array(3).fill("Examplemart"), ...[1, 2, 3, 4, 5, 6].map((i) => `Cornerstore ${i}`)]);
  assert.deepEqual(cashiers.held_back, [{ employer: "Examplemart", count: 22 }]);

  // the cap starts again on each page: 1-3 shown and 4-25 skipped before the first cornerstore fills the page of 4
  const four = await pages({ titles: ["cashier"], states: ["OH"], limit: 4 }, fixture());
  assert.deepEqual(four.map((page) => page.jobs.length), [4, 4, 1]);
  const two = await pages({ titles: ["cashier"], states: ["OH"], limit: 2 }, fixture());
  assert.deepEqual(two.map((page) => page.jobs.length), [...Array(12).fill(2), 2, 2, 2, 1]);
});

test("days counts back from the request to the minute, and the cursor keeps the first page's cut-off", async () => {
  const input = { titles: ["tour guide"], states: ["FL"] };
  const first = await search(input, fixture());
  assert.deepEqual(names(first), ["guide-today", "guide-ahead-3h", "guide-13d-23h59", "guide-14d"]);
  assert.equal(first.jobs[0]!.posted, "2026-12-29");
  assert.equal(first.jobs[1]!.posted, "2026-12-29T08:00Z");
  assert.deepEqual(names(await search({ ...input, days: 30 }, fixture())),
    ["guide-today", "guide-ahead-3h", "guide-13d-23h59", "guide-14d", "guide-14d-1m", "guide-30d"]);

  const page = await search({ ...input, limit: 3 }, fixture());
  assert.equal((await search(input, fixture(NOW + 1))).counts.matches, 3, "14 days and a millisecond is too old");
  const later = await search({ ...input, limit: 3, cursor: page.next_cursor }, fixture(NOW + MINUTE));
  assert.deepEqual(names(later), ["guide-14d"]);
  assert.equal(later.counts.matches, 4);
  assert.equal((await search(input, fixture(NOW + 20 * DAY))).counts.matches, 0);
});

test("near: distance, unknown towns, and a town without jobs", async () => {
  const near = (town: string, miles: number) => search({ titles: ["welder"], states: ["OH"], near: { town, state: "OH", miles } }, fixture());
  const from = async (town: string, miles: number) => names(await near(town, miles)).map((name) => name.slice(7));
  assert.deepEqual(await from("Dayton", 23), ["1", "2"]);
  assert.deepEqual(await from("DAYTON", 24), ["1", "2", "3"]);
  assert.deepEqual(await from("Dayton", 47), ["1", "2", "3"]);
  assert.deepEqual(await from("Dayton", 48), ["1", "2", "3", "4"]);
  assert.deepEqual(await from("Dayton", 100), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(await from("Dayton", 0), ["1"]);
  assert.deepEqual(await from("yellow springs", 16), ["2", "3"]);
  assert.deepEqual(await from("Yellow Springs", 9), []);
  const result = await near("Dayton", 25);
  assert.equal(result.counts.town_unknown, 2);
  assert.equal(result.counts.matches, 3);
  assert.match(result.next_step, /Only 3 jobs matched.*OH without near to see 2 jobs/);
  await assert.rejects(near("Atlantis", 25), refusal("bad_input", /no town called "Atlantis" is known in OH/, /larger town/));
  const strictTown = await search({ titles: ["welder"], states: ["OH"], near: { town: "Dayton", state: "OH" }, exclude_title_words: ["welder"] }, fixture());
  assert.equal(strictTown.counts.town_unknown, 0, "town_unknown counts only jobs passing the other filters");
});

test("near leaves other partitions alone and says so", async () => {
  const result = await search({ titles: ["line cook"], states: ["TX", "OH"], near: { town: "Dayton", state: "OH", miles: 5 } }, fixture());
  assert.deepEqual(names(result), ["cook-3", "cook-4", "cook-6", "cook-5"]);
  assert.deepEqual(result.filters_not_applied, [{ filter: "near", reason: "it applies to OH only; jobs in TX are not limited by distance" }]);
});

test("jobs of one minute come in partition order, then row order", async () => {
  const result = await search({ titles: ["line cook"], states: ["TX", "OH"] }, fixture());
  assert.deepEqual(names(result), ["cook-2", "cook-3", "cook-1", "cook-4", "cook-6", "cook-5"]);
  const paged = await pages({ titles: ["line cook"], states: ["TX", "OH"], limit: 1 }, fixture());
  assert.deepEqual(paged.flatMap(names), names(result));
});

test("a job in several partitions is one job", async () => {
  const result = await search({ titles: ["data analyst"], states: ["REMOTE", "TX", "OH"] }, fixture());
  assert.deepEqual(names(result), ["groups-1", "groups-7", "analyst-boise"]);
  assert.equal(result.counts.matches, 3);
  assert.deepEqual(result.counts.by_title, [{ title: "data analyst", matches: 3 }]);
  assert.deepEqual(result.jobs[0], {
    title: "Data Analyst", employer: "Numbers Up", place: "Cincinnati, OH; Austin, TX - Remote", date: "2026-12-28T01:30Z",
    date_basis: "posted", posted: "2026-12-28T01:30Z",
    date_only: false, redated: false, state_inferred: false, remote: true, hybrid: false, type: "full", pay: "$70,000 - $85,000 a year",
    source: "career_site", url: "https://jobs.example.com/groups-1", postings: 6,
    also: ["groups-2", "groups-3", "groups-4"].map((name) => `https://jobs.example.com/${name}`),
    earlier_postings: 0, listed_in: { towns: 2, states: 2 }, details: { pay: "stated", location: "stated", duties: "not checked" },
  });
  assert.equal(result.jobs[1]!.pay, null);
});

test("a job says how many earlier postings are gone, where else its title is listed, and which details it states", async () => {
  const input = { titles: ["pastry chef", "dishwasher", "oven technician", "bread baker"], states: ["UT", "NV", "UNKNOWN"], days: 30, max_per_employer: 40 };
  const result = await search(input, fixture());
  assert.equal(result.earlier_postings_since, "2026-12-01");
  const facts = result.jobs.map((job) => [job.url.replace("https://jobs.example.com/facts-", ""), job.earlier_postings, job.postings,
    `${job.listed_in.towns}/${job.listed_in.states}`, ...Object.values(job.details)]);
  // newest first, whatever the facts say
  assert.deepEqual(facts, [
    ["unknown", 0, 1, "4/2", "not checked", "not checked", "not checked"],
    ["nowhere", null, 1, "4/2", "not checked", "not stated", "not checked"],
    ["baker-5", 0, 1, "4/2", "not checked", "stated", "not checked"],
    ["baker-4", 0, 1, "4/2", "not checked", "stated", "not checked"],
    ["baker-3", 0, 1, "4/2", "not checked", "stated", "not checked"],
    ["baker-2", 0, 1, "4/2", "not checked", "stated", "not checked"],
    ["baker-1", 0, 1, "4/2", "not checked", "stated", "stated"],
    ["again", 1, 1, "1/1", "not stated", "stated", "stated"],
    ["twin-1", 0, 2, "1/1", "stated", "stated", "not checked"],
    ["start", null, 1, "1/1", "not checked", "stated", "not stated"],
  ]);
  assert.deepEqual(Object.keys(result.jobs[0]!.details), ["pay", "location", "duties"]);
});

test("a row whose posting facts are damaged is refused, not guessed", async () => {
  const answer = (facts: unknown[]) =>
    search({ titles: ["cook"], states: ["CA"] }, memory(writeIndex({ CA: [{ title: "cook", employer: 0, group: 0, minute: 43_000, facts }] })));
  assert.equal((await answer([3, 1, 1, 0, 1, 2, 0])).jobs[0]!.earlier_postings, 3);
  for (const facts of [[], [-1, 1, 1, 0, 1, 2, 0], ["1", 1, 1, 0, 1, 2, 0], [1, null, 1, 0, 1, 2, 0], [1, 1, 1, 0, 1], [1, 1, 1, 0, 1, 3, 0], [1, 1, 1, 0, 1, "constructor", 0],
    [1, 1, 1, 0, 1, 2], [1, 1, 1, 0, 1, 2, 1]]) {
    await assert.rejects(answer(facts), refusal("unavailable"), JSON.stringify(facts));
  }
});

test("words sharing the first hash are told apart by the second", async () => {
  assert.equal(hash("liquid"), hash("costarring"));
  assert.notEqual(checkHash("liquid"), checkHash("costarring"));
  const row = (title: string, group: number): Row => ({ title, employer: group, group, minute: 43_000 - group });
  const dancer = row("costarring dancer", 0);
  const liquids = [row("liquid operator", 1), row("liquid dancer", 2)];
  const find = (rows: Row[], input: object) => search({ states: ["CA"], ...input }, memory(writeIndex({ CA: rows })));
  const counts = (result: SearchResult) => [result.counts.matches, ...result.counts.by_title.map((one) => one.matches)];
  const titles = ["liquid", "costarring", "liquid dancer", "costarring dancer"];

  assert.deepEqual(counts(await find([dancer, ...liquids], { titles })), [3, 2, 1, 1, 1]);
  assert.deepEqual(names(await find([dancer, ...liquids], { titles: ["liquid"] })), ["CA-1", "CA-2"]);
  assert.deepEqual(names(await find([dancer, ...liquids], { titles: ["costarring"] })), ["CA-0"]);
  assert.deepEqual(names(await find([dancer, ...liquids], { titles: ["dancer"], exclude_title_words: ["liquid"] })), ["CA-0"]);
  assert.deepEqual(names(await find([dancer, ...liquids], { titles: ["dancer"], exclude_title_words: ["costarring"] })), ["CA-2"]);

  // a word that is not in the build must not pick up the other's jobs
  assert.deepEqual(counts(await find([dancer], { titles })), [1, 0, 1, 0, 1]);
  assert.deepEqual(counts(await find(liquids, { titles })), [2, 2, 0, 1, 0]);
  const none = await find([dancer], { titles: ["liquid"] });
  assert.deepEqual(none.jobs, []);
  assert.match(none.next_step, /related_titles/);
});

test("excluded words", async () => {
  const software = async (titles: string[], exclude_title_words: string[]) =>
    names(await search({ titles, states: ["CA"], exclude_title_words }, fixture())).map((name) => name.slice(9));
  assert.deepEqual(await software(["software"], []), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(await software(["software engineer"], ["seniors"]), ["2", "4", "5"]);
  assert.deepEqual(await software(["software engineer"], ["senior", "Lead"]), ["2", "4"]);
  assert.deepEqual(await software(["software"], ["Managers"]), ["1", "2", "4", "5"]);
  assert.deepEqual(await software(["software", "software engineer"], ["Engineers"]), ["3"]);
  const none = await search({ titles: ["software"], states: ["CA"], exclude_title_words: ["software"] }, fixture());
  assert.equal(none.counts.matches, 0);
  assert.match(none.next_step, /filters left none.*exclude_title_words/);
});

test("next_step names what to change when the filters left nothing", async () => {
  const none = await search({ titles: ["bus driver"], states: ["MO"], days: 2, type: "part", type_strict: true, near: { town: "St Louis", state: "MO" } }, fixture());
  assert.equal(none.counts.matches, 0);
  assert.equal(none.next_step,
    "Jobs with these titles exist but the filters left none: search again with near.miles of up to 100 or days of 30 or type_strict false.");
});

// --- size rule ---------------------------------------------------------------------------------------

/** One title word in each of the first `count` buckets. */
function wordsInBuckets(count: number): string[] {
  const found: string[] = [];
  for (let i = 0; found.filter(Boolean).length < count; i++) {
    const bucket = hash(`q${i}`) % 16;
    if (bucket < count) found[bucket] ??= `q${i}`;
  }
  return found;
}

test("the size rule: index files", async () => {
  const input = (buckets: number, states: string[]) => {
    const words = wordsInBuckets(buckets);
    return { titles: [words.slice(0, 8), words.slice(8)].filter((part) => part.length > 0).map((part) => part.join(" ")), states };
  };
  for (const [buckets, states, reads] of [[8, ["CA", "OH", "TX"], 27], [13, ["OH", "TX"], 28], [16, ["TX"], 17]] as const) {
    const ctx = fixture();
    await search(input(buckets, [...states]), ctx);
    assert.deepEqual(ctx.reads, { meta: 1, index: reads, rows: 0 });
  }
  const ctx = fixture();
  await assert.rejects(search(input(9, ["TX", "CA", "OH"]), ctx),
    refusal("split_request", /30 index files \(at most 29\)/, /^Send the same search in parts: search TX and CA, then OH alone\.$/));
  await assert.rejects(search(input(14, ["OH", "TX"]), ctx), refusal("split_request", /30 index files/, /search OH alone, then TX alone\./));
  assert.deepEqual(ctx.reads, { meta: 1, index: 0, rows: 0 }, "refused before any index file is read");

  const words = wordsInBuckets(9);
  const excluded = { titles: [words.slice(0, 8).join(" ")], exclude_title_words: [words[8]!], states: ["TX", "CA", "OH"] };
  await assert.rejects(search(excluded, fixture()), refusal("split_request"), "excluded words count too");
});

test("the size rule: rows", async () => {
  const sized = (CA: number, TX: number, REMOTE: number) => {
    const partitions = { ...Object.fromEntries(PARTITIONS.map((place) => [place, 0])), CA, TX, REMOTE };
    return withMeta({ partitions, rows: CA + TX + REMOTE });
  };
  const input = { titles: ["nurse"], states: ["CA", "TX", "REMOTE"] };
  await assert.rejects(search({ ...input, near: { town: "Austin", state: "TX" } }, sized(120_000, 90_000, 1)),
    refusal("split_request", /210,001 jobs \(at most 210,000\)/, /search CA and TX, then REMOTE alone, giving near only where TX is searched\./));
  await assert.rejects(search(input, sized(150_000, 90_000, 50_000)), refusal("split_request", /./, /search CA alone, then TX and REMOTE\./));
  // 210,000 is accepted: the search goes on to the column files, whose row counts are not these
  await assert.rejects(search(input, sized(120_000, 89_999, 1)), refusal("unavailable", /another build/));
});

// --- cursors -----------------------------------------------------------------------------------------

test("cursors that no search returned are refused", async () => {
  const input = { titles: ["forklift operator"], states: ["TX"], limit: 5 };
  const good = (await search(input, fixture())).next_cursor!;
  const [build, cutoff] = good.split(".");
  const bad = [
    "x", `${good} `, `${good}\n`, `${good}.1`, `${build}.${cutoff}`, `${build}.${cutoff}.-1`, `${build}.${cutoff}.1e3`, `${build}.${cutoff}.0`,
    `${build}.43201.5`, `${build}.99999999.5`, `${build}.${cutoff}.60`, `${build}.${cutoff}.9999999`, `../${good}`, `${build}.NaN.5`,
  ];
  for (const cursor of bad) await assert.rejects(search({ ...input, cursor }, fixture()), refusal("bad_input", /cursor/, /without cursor/), cursor);
  assert.throws(() => parseInput("search_jobs", { ...input, cursor: "1".repeat(81) }), refusal("bad_input"));
  assert.throws(() => parseInput("search_jobs", { ...input, cursor: "" }), refusal("bad_input"));
});

test("a cursor from another build of the same second is refused", async () => {
  const row = (i: number): Row => ({ title: "baker", employer: i, group: i, minute: 43_000 - i });
  const one = writeIndex({ OH: [0, 1, 2].map(row) }, {}, "aaaaaaaaaaaa");
  const two = writeIndex({ OH: [0, 1, 2, 3].map(row) }, {}, "bbbbbbbbbbbb");
  const input = { titles: ["baker"], states: ["OH"], limit: 1 };
  const cursor = (await search(input, memory(one))).next_cursor;
  assert.deepEqual(names(await search({ ...input, cursor }, memory(one))), ["OH-1"]);
  await assert.rejects(search({ ...input, cursor }, memory(two)), refusal("index_changed", /updated/, /without cursor/));
});

// --- small indexes made here -------------------------------------------------------------------------

test("a page reads at most 15 row files and loses nothing", async () => {
  // 20 row files; the newest jobs take turns between them
  const rows = Array.from({ length: 4000 }, (_, i): Row => ({ title: i % 200 < 3 ? "baker" : "other", employer: i, group: i, minute: 40_000 - (i % 200) }));
  const files = writeIndex({ OH: rows });
  const input = { titles: ["baker"], states: ["OH"], limit: 40, days: 30 };
  const ctx = memory(files);
  const first = await search(input, ctx);
  assert.deepEqual(names(first), Array.from({ length: 15 }, (_, i) => `OH-${i * 200}`));
  assert.equal(ctx.reads.rows, 15);
  const all = await pages(input, memory(files));
  assert.deepEqual(all.flatMap(names), [0, 1, 2].flatMap((k) => Array.from({ length: 20 }, (_, i) => `OH-${i * 200 + k}`)));
});

test("a page looks at 2,000 matches at most", async () => {
  const rows = Array.from({ length: 4500 }, (_, i): Row => ({ title: "baker", employer: 7, group: i, minute: 30_000 }));
  const all = await pages({ titles: ["baker"], states: ["OH"], days: 30, max_per_employer: 1 }, memory(writeIndex({ OH: rows })));
  assert.deepEqual(all.map(names), [["OH-0"], ["OH-2000"], ["OH-4000"]]);
  assert.deepEqual(all.map((page) => page.held_back), [1999, 1999, 499].map((count) => [{ employer: "Employer 7", count }]));
});

test("town_unknown leaves out jobs found in another partition, in either order", async () => {
  const town = { key: "dayton", lat: 39.75, lon: -84.2 };
  const row = (group: number, place = 0): Row => ({ title: "baker", employer: group, group, minute: 40_000, place });
  const files = writeIndex({ CA: [row(1)], OH: [row(1), row(2), row(3), row(4, 1)], TX: [row(3)] }, { OH: [town] });
  const result = await search({ titles: ["baker"], states: ["OH", "CA", "TX"], near: { town: "Dayton", state: "OH" }, days: 30 }, memory(files));
  assert.deepEqual(names(result), ["CA-0", "OH-3", "TX-0"]);
  assert.equal(result.counts.matches, 3);
  assert.equal(result.counts.town_unknown, 1); // only job 2
});

test("near is inclusive at the exact distance, across a line of latitude or longitude", async () => {
  const [lat, lon] = [40, -84];
  for (const other of [[40.5, -84], [39.5, -84], [40, -84.5], [40, -83.5]] as const) {
    const towns = [{ key: "here", lat, lon }, { key: "there", lat: other[0], lon: other[1] }];
    const files = writeIndex({ OH: [{ title: "baker", employer: 0, group: 0, minute: 40_000, place: 2 }] }, { OH: towns });
    const miles = milesBetween(lat, lon, other[0], other[1]);
    const count = async (radius: number) =>
      (await search({ titles: ["baker"], states: ["OH"], days: 30, near: { town: "Here", state: "OH", miles: radius } }, memory(files))).counts.matches;
    assert.equal(await count(miles), 1);
    assert.equal(await count(miles - 1e-6), 0);
  }
});

test("random indexes give what a plain filter and sort give", async () => {
  let seed = 7;
  const random = (below: number) => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff) % below;
  const vocabulary = ["nurse", "lead", "night", "sales", "clerk", "cook"];
  for (let round = 0; round < 25; round++) {
    const groups = Array.from({ length: 300 }, () => ({
      title: vocabulary.filter(() => random(3) === 0).join(" ") || "none",
      employer: random(20), type: random(6), minute: 43_200 - random(2) * random(40_000) - random(5),
    }));
    const partitions: Record<string, Row[]> = {};
    for (const place of ["CA", "TX", "REMOTE"]) {
      partitions[place] = groups.flatMap((g, group) =>
        random(2) ? [{ title: g.title, employer: g.employer, group, minute: Math.max(0, g.minute - random(2)), flags: g.type, place: random(3) }] : []);
    }
    const towns = { TX: [{ key: "austin", lat: 30, lon: -97 }, { key: "far", lat: 33, lon: -97 }] };
    const days = 1 + random(30);
    const limit = 1 + random(40);
    const input = {
      titles: ["nurse", "lead night", "sales clerk"], states: ["REMOTE", "TX", "CA"], days, limit, max_per_employer: 40,
      type: "part", exclude_title_words: ["cooks"], near: { town: "Austin", state: "TX" },
    };

    const has = (title: string, all: string) => all.split(" ").every((word) => title.split(" ").includes(word));
    const seen = new Set<number>();
    const townless = new Set<number>();
    const expected: { minute: number; url: string; title: string; type: number }[] = [];
    for (const place of ["CA", "TX", "REMOTE"]) {
      partitions[place]!.forEach((row, i) => {
        if (!input.titles.some((title) => has(row.title, title)) || has(row.title, "cook")) return;
        if (row.minute < 43_200 - days * 1440 || ![0, 2].includes(row.flags!)) return;
        if (place === "TX" && row.place === 2) return;
        if (place === "TX" && row.place === 0) return void townless.add(row.group);
        if (seen.has(row.group)) return;
        seen.add(row.group);
        expected.push({ minute: row.minute, url: `${place}-${i}`, title: row.title, type: row.flags! });
      });
    }
    expected.sort((a, b) => b.minute - a.minute); // stable, so partition and row order stay

    const all = await pages(input, memory(writeIndex(partitions, towns)));
    assert.deepEqual(all.flatMap(names), expected.map((job) => job.url), `round ${round}`);
    assert.deepEqual(all[0]!.counts, {
      matches: expected.length,
      by_title: input.titles.map((title) => ({ title, matches: expected.filter((job) => has(job.title, title)).length })),
      type_not_stated: expected.filter((job) => job.type === 0).length,
      town_unknown: [...townless].filter((group) => !seen.has(group)).length,
      state_unknown_in_index: 0,
    }, `round ${round}`);
  }
});

// --- meta.json, age and damaged files ----------------------------------------------------------------

test("meta.json is kept for 60 seconds", async () => {
  let now = NOW;
  const ctx = { ...fixture(), clock: { now: () => now } };
  const input = { titles: ["nurse"], states: ["CA"] };
  await search(input, ctx);
  now += 59_999;
  await search(input, ctx);
  assert.equal(ctx.reads.meta, 1);
  now += 1;
  await search(input, ctx);
  assert.equal(ctx.reads.meta, 2);
});

test("files replaced under a running reader are not mixed", async () => {
  const row = (i: number): Row => ({ title: "baker", employer: i, group: i, minute: 43_000 });
  let files = writeIndex({ OH: [row(0)] }, {}, "aaaaaaaaaaaa");
  const ctx = context((path) => files.get(path) ?? null);
  const input = { titles: ["baker"], states: ["OH"] };
  assert.equal((await search(input, ctx)).counts.matches, 1);
  files = writeIndex({ OH: [row(0), row(1)] }, {}, "bbbbbbbbbbbb");
  await assert.rejects(search(input, ctx), refusal("unavailable", /another build/, /Try again/));
  assert.equal((await search(input, ctx)).counts.matches, 2, "the next call reads the new meta.json");
});

test("stale_warning appears once the source snapshot is over 3 days old", async () => {
  const meta = await loadMeta(fixture());
  const snapshot = Date.parse("2026-12-29T06:30:00Z");
  const at = (now: number) => common(meta, { now: () => now }, "next").stale_warning;
  assert.equal(at(snapshot + 3 * DAY), undefined);
  assert.match(at(snapshot + 3 * DAY + 1)!, /2026-12-29, 3 days ago/);
  const rebuilt = await search({ titles: ["nurse"], states: ["CA"] }, withMeta({ source_snapshot_at: "2026-12-25T06:30:00Z" }));
  assert.match(rebuilt.stale_warning!, /2026-12-25, 4 days ago/);
});

test("missing and damaged files are unavailable, never a crash", async () => {
  const input = { titles: ["registered nurse", "nurse"], states: ["CA"], near: { town: "Los Angeles", state: "CA", miles: 100 } };
  const ctx = fixture();
  await search(input, ctx);
  const damaged = (path: string, file: ArrayBuffer | null) => context((asked) => (asked === path ? file : fixtureFile(asked)));
  for (const path of ctx.assets.paths) {
    await assert.rejects(search(input, damaged(path, null)), refusal("unavailable"), path);
    const whole = fixtureFile(path)!;
    const cuts = new Set([0, 1, 3, 4, 7, 8, 12, whole.byteLength >> 1, whole.byteLength - 4, whole.byteLength - 1]);
    for (const cut of cuts) await assert.rejects(search(input, damaged(path, whole.slice(0, cut))), refusal("unavailable"), `${path} cut to ${cut}`);

    const step = Math.max(4, Math.floor(whole.byteLength / 400) * 4);
    for (let at = 0; at + 4 <= whole.byteLength; at += step) {
      for (const value of [0xffffffff, 0x7fffffff, 0]) {
        const copy = whole.slice(0);
        new DataView(copy).setUint32(at, value, true);
        try {
          await search(input, damaged(path, copy)); // some changes only alter an answer
        } catch (error) {
          assert.ok(error instanceof RouterError, `${path} at ${at}: ${error}`);
          assert.ok(error.code === "unavailable" || error.code === "bad_input", `${path} at ${at}: ${error.code}`);
        }
      }
    }
  }
  await assert.rejects(search(input, context(() => { throw new Error("network"); })), refusal("unavailable"));
  for (const text of ["", "null", "[]", "{}", '{"build_id":5}']) {
    await assert.rejects(search(input, damaged("meta.json", textBuffer(text))), refusal("unavailable"), text);
  }
});
