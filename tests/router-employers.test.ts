import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findEmployers } from "../src/router/employers";
import type { Context } from "../src/router/index-reader";
import { parseInput } from "../src/router/input";
import { relatedTitles } from "../src/router/titles";
import { RouterError, type ErrorCode } from "../src/router/types";
import { hash } from "../src/router/words";

const NOW = Date.parse("2026-12-29T08:00:00Z"); // the fixture's build time

function fixtureFile(path: string): ArrayBuffer | null {
  try {
    return new Uint8Array(readFileSync(new URL(`./fixtures/router/index/${path}`, import.meta.url))).buffer;
  } catch {
    return null;
  }
}

function fixture(change: (path: string, file: ArrayBuffer | null) => ArrayBuffer | null = (_, file) => file) {
  const paths: string[] = [];
  const ctx = {
    assets: { read: async (path: string) => (paths.push(path), change(path, fixtureFile(path))) },
    clock: { now: () => NOW },
    reads: { meta: 0, index: 0, rows: 0 },
    paths,
  };
  return ctx satisfies Context;
}

const employers = (input: object, ctx: Context) => findEmployers(parseInput("find_employers", input), ctx);
const related = (titles: string[], ctx: Context) => relatedTitles(parseInput("related_titles", { titles }), ctx);
const refusal = (code: ErrorCode) => (error: unknown) => error instanceof RouterError && error.code === code;

test("an employer hiring in two states has a pair for each, with that state's record", async () => {
  const ctx = fixture();
  const result = await employers({ titles: ["machinist"], states: ["TX", "OH"] }, ctx);
  assert.deepEqual(result.employers, [
    {
      name: "Acme Widgets", state: "OH", matching_jobs: 3, newest_match: "2026-12-25T08:00Z", rows_in_state: 3,
      jobs_link: "https://job-boards.greenhouse.io/acmewidgets",
      summary: "Recent postings: 3 machinist. Towns: 1 cincinnati, 1 cleveland, 1 columbus. Newest: 2026-12-25. Pay: $25 - $32 per hour",
    },
    {
      name: "Acme Widgets", state: "TX", matching_jobs: 2, newest_match: "2026-12-26T08:00Z", rows_in_state: 2,
      jobs_link: "https://job-boards.greenhouse.io/acmewidgets",
      summary: "Recent postings: 2 machinist. Towns: 1 austin, 1 dallas. Newest: 2026-12-26. no pay in our index",
    },
  ]);
  assert.deepEqual(ctx.reads, { meta: 1, index: 4, rows: 1 });
  assert.equal(result.index_built_at, "2026-12-29T08:00:00Z");
  assert.match(result.next_step, /search_jobs/);
  assert.equal(result.not_covered[0], "LinkedIn, Indeed and other sites were not searched; see search_recipes");
});

test("ranked by matches, then newest match; a link only where the board is known", async () => {
  const result = await employers({ titles: ["cashier"], states: ["OH"] }, fixture());
  assert.deepEqual(result.employers.map((one) => [one.name, one.matching_jobs]),
    [["Examplemart", 25], ...[1, 2, 3, 4, 5, 6].map((i) => [`Cornerstore ${i}`, 1])]);
  assert.equal(result.employers[0]!.jobs_link, "https://examplemart.wd5.myworkdayjobs.com/Stores");
  assert.equal(result.employers[0]!.rows_in_state, 26); // and the stock clerk
  assert.equal(result.employers[0]!.newest_match, "2026-12-27T08:00Z");
  assert.equal(result.employers[1]!.jobs_link, null);
});

test("a job in several partitions counts once in each pair", async () => {
  const result = await employers({ titles: ["data analyst"], states: ["OH", "TX", "REMOTE"] }, fixture());
  assert.deepEqual(result.employers.map((one) => [one.name, one.state, one.matching_jobs, one.newest_match]), [
    ["Numbers Up", "OH", 2, "2026-12-28T01:30Z"],
    ["Numbers Up", "TX", 2, "2026-12-28T01:30Z"],
    ["Numbers Up", "REMOTE", 2, "2026-12-28T01:30Z"],
    ["Spud Statistics", "REMOTE", 1, "2026-12-24T07:00Z"],
  ]);
});

test("equal matches and minute: partition, then employer number", async () => {
  const result = await employers({ titles: ["line cook"], states: ["TX", "OH"] }, fixture());
  assert.deepEqual(result.employers.map((one) => one.name), [1, 2, 3, 4, 5, 6].map((i) => `Tied Kitchen ${i}`));
});

test("limit, and at most 15 employer files", async () => {
  const input = { titles: ["forklift operator", "warehouse associate"], states: ["TX"], limit: 15 };
  const ctx = fixture();
  const result = await employers(input, ctx);
  assert.deepEqual(result.employers.map((one) => one.name), Array.from({ length: 15 }, (_, i) => `Paging Freight ${String(i + 1).padStart(2, "0")}`));
  assert.ok(ctx.reads.rows >= 1 && ctx.reads.rows <= 15);
  assert.equal(new Set(ctx.paths).size, ctx.paths.length);
  assert.equal((await employers({ ...input, limit: 1 }, fixture())).employers.length, 1);
});

test("a date without a time is shown without one", async () => {
  const result = await employers({ titles: ["valet"], states: ["FL"] }, fixture());
  assert.deepEqual(result.employers.map((one) => [one.name, one.newest_match, one.rows_in_state]), [["Tenfold Hotels", "2026-12-22", 10]]);
});

test("near and days apply as in search_jobs", async () => {
  const welders = (more: object) => employers({ titles: ["welder"], states: ["OH", "TX"], ...more }, fixture());
  const near = await welders({ near: { town: "Dayton", state: "OH" } });
  assert.deepEqual(near.employers.map((one) => one.name), ["Sparkworks 1", "Sparkworks 2", "Sparkworks 3"]);
  assert.match(near.not_covered.join("\n"), /2 jobs in OH [^]*near applies to OH only/);
  await assert.rejects(welders({ near: { town: "Atlantis", state: "OH" } }), refusal("bad_input"));
  const none = await welders({ days: 1 });
  assert.deepEqual(none.employers, []);
  assert.match(none.next_step, /days of 30/);
  assert.match((await employers({ titles: ["zeppelin"], states: ["CA"] }, fixture())).next_step, /related_titles/);
});

test("the size rule applies", async () => {
  // 24 words in three titles; with three states more than 8 different buckets are too many
  const titles = [0, 8, 16].map((from) => Array.from({ length: 8 }, (_, i) => `q${from + i}`).join(" "));
  assert.ok(new Set(titles.join(" ").split(" ").map((word) => hash(word) % 16)).size > 8);
  await assert.rejects(employers({ titles, states: ["OH", "TX", "CA"] }, fixture()), refusal("split_request"));
});

test("damaged employer files are unavailable", async () => {
  const input = { titles: ["machinist"], states: ["OH"] };
  const records = (record: string) => {
    const text = new TextEncoder().encode(record);
    const file = new Uint8Array(12 + 200 * 4 + text.length);
    new DataView(file.buffer).setUint32(0, 200, true);
    for (let i = 1; i <= 200; i++) new DataView(file.buffer).setUint32(4 + 4 * i, 0, true);
    file.set(text, 808);
    return file.buffer;
  };
  const changes: ((file: ArrayBuffer) => ArrayBuffer | null)[] = [
    () => null, (file) => file.slice(0, 6), (file) => file.slice(0, 100), (file) => file.slice(0, file.byteLength >> 5),
    (file) => { const copy = file.slice(0); new Uint32Array(copy, 4, 90).fill(0xffffffff); return copy; },
    () => records("{}"),
  ];
  for (const change of changes) {
    await assert.rejects(employers(input, fixture((path, file) => (path.startsWith("e/") ? change(file!) : file))), refusal("unavailable"));
  }
});

test("related titles: other titles of the occupation with jobs in this build, most first", async () => {
  const ctx = fixture();
  const result = await related(["Registered Nurses", "forklift operator", "zeppelin upholsterer"], ctx);
  assert.deepEqual(result.titles, [
    { title: "Registered Nurses", related: ["Nurse", "Discharge Planner", "Field Nurse"] }, // 10 jobs, then 1 and 1
    { title: "forklift operator", related: ["Truck Driver"] },
    { title: "zeppelin upholsterer", related: [] },
  ]);
  assert.match(result.next_step, /search_jobs/);
  assert.equal(ctx.reads.meta, 1);
  assert.ok(ctx.reads.index <= 3);
  assert.match((await related(["zeppelin upholsterer"], fixture())).next_step, /No related titles/);
});

test("related titles: only the asked list is read, brackets and quotes included", async () => {
  const list = ['Clerk ] "B"', "back\\slash", 'fake":["x'];
  const text = JSON.stringify({ "head clerk": ['"clerk":["wrong"]'], clerk: list, zoo: [] });
  const file = (body: string) => fixture((path, whole) => (path.startsWith("a/") ? (new TextEncoder().encode(body).slice().buffer as ArrayBuffer) : whole));
  assert.deepEqual((await related(["clerk"], file(text))).titles, [{ title: "clerk", related: list }]);
  await assert.rejects(related(["clerk"], file(text.slice(0, 60))), refusal("unavailable"));
  await assert.rejects(related(["clerk"], file('{"clerk":[1]}')), refusal("unavailable"));
  await assert.rejects(related(["clerk"], fixture((path, whole) => (path.startsWith("a/") ? null : whole))), refusal("unavailable"));
});

test("related titles do not depend on how the JSON file is spaced", async () => {
  const spaced = fixture((path, file) => {
    if (!file || !path.startsWith("a/")) return file;
    const text = JSON.stringify(JSON.parse(new TextDecoder().decode(file)), null, 4).replaceAll('":', `"${" ".repeat(500)}:\n`);
    return new TextEncoder().encode(text).buffer;
  });
  const titles = ["Registered Nurses", "zeppelin pilot", "forklift operator"];
  const plain = await related(titles, fixture());
  assert.deepEqual(plain.titles[0]!.related, ["Nurse", "Discharge Planner", "Field Nurse"]);
  assert.deepEqual((await related(titles, spaced)).titles, plain.titles);
});
