// Offline checks of a built site folder before it is published (contract section 1).
//   node scripts/router/validate.mjs --dir DIR
// Limits, every file's shape, the counts of meta.json against the files, and real searches through the real code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

register();
const source = (name) => import(new URL(`../../src/router/${name}.ts`, import.meta.url).href);
const { PARTITIONS, parseInput } = await source("input");
const { searchJobs } = await source("search");
const { findEmployers } = await source("employers");
const { relatedTitles } = await source("titles");
const { hash, wordsOf } = await source("words");

const MAX_FILES = 18_000;
const MAX_BYTES = 5 * 1024 * 1024;
const STATIC = ["index.html", "llms.txt", "skill.md"];

const argv = process.argv.slice(2);
const { values } = parseArgs({ args: argv[0] === "--" ? argv.slice(1) : argv, options: { dir: { type: "string" } } });
assert.ok(values.dir, "--dir is required");
const root = values.dir;

const read = (path) => readFileSync(join(root, path));
/** A copy of its own, so that typed arrays start at offset 0. */
const buffer = (path) => new Uint8Array(read(path)).buffer;

const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory())
  .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
  .sort();
assert.ok(files.length <= MAX_FILES, `${files.length} files, the limit is ${MAX_FILES}`);
for (const path of files) {
  const { size } = statSync(join(root, path));
  assert.ok(size <= MAX_BYTES, `${path} has ${size} bytes, the limit is ${MAX_BYTES}`);
}
const present = new Set(files);
const expected = new Set();
const need = (path) => {
  assert.ok(present.has(path), `${path} is missing`);
  expected.add(path);
  return path;
};

const meta = JSON.parse(read(need("meta.json")));
assert.match(meta.build_id, /^\d{8}T\d{6}-[0-9a-f]{12}$/, "meta.json build_id");
for (const field of ["built_at", "source_snapshot_at", "ledger_began", "earlier_since"]) {
  assert.ok(!Number.isNaN(Date.parse(meta[field])), `meta.json ${field}`);
}
assert.ok(["a", "b"].includes(meta.summary), "meta.json summary");
assert.deepEqual(Object.keys(meta.partitions).sort(), [...PARTITIONS].sort(), "meta.json partitions");
assert.equal(Object.values(meta.partitions).reduce((sum, n) => sum + n, 0), meta.rows, "meta.json rows is not the sum of its partitions");
STATIC.forEach(need);

const digest = createHash("sha256");
for (const path of files) {
  if (path !== "meta.json") digest.update(`${path} ${createHash("sha256").update(read(path)).digest("hex")}\n`);
}
assert.equal(meta.build_id.slice(16), digest.digest("hex").slice(0, 12), "the files do not match meta.json's build_id");

/** The records of a framed file. */
function records(path) {
  const data = read(path);
  const count = data.readUInt32LE(0);
  const head = 8 + 4 * count;
  const offset = (i) => data.readUInt32LE(4 + 4 * i);
  assert.ok(data.length >= head && offset(0) === 0 && head + offset(count) === data.length, `${path} is cut or too long`);
  return Array.from({ length: count }, (_, i) => {
    assert.ok(offset(i) <= offset(i + 1), `${path} offsets go backwards`);
    return JSON.parse(data.toString("utf8", head + offset(i), head + offset(i + 1)));
  });
}
const isText = (value) => typeof value === "string";
const DATE = /^\d{4}-\d\d-\d\d(T\d\d:\d\dZ)?$/;
const isCount = (value) => Number.isInteger(value) && value >= 0;

// Employers first: the column files are checked against them.
const employers = [];
for (let n = 0; present.has(`e/${n}.bin`); n++) {
  const chunk = records(need(`e/${n}.bin`));
  assert.ok(chunk.length > 0 && chunk.length <= 100 && employers.length === 100 * n, `e/${n}.bin has a wrong number of employers`);
  for (const one of chunk) {
    assert.ok(isText(one.name) && (one.jobs_link === null || isText(one.jobs_link)), `e/${n}.bin has a bad record`);
    for (const [place, own] of Object.entries(one.partitions)) {
      assert.ok(PARTITIONS.includes(place) && Number.isInteger(own[0]) && own[0] > 0 && isText(own[1]), `e/${n}.bin has a bad record`);
    }
    employers.push(one);
  }
}

const samples = new Map();
for (const place of PARTITIONS) {
  const path = need(`c/${place}.bin`);
  const file = buffer(path);
  const [n, np] = new Uint32Array(file, 0, 2);
  assert.equal(file.byteLength, 8 + 16 * np + 13 * n, `${path} length`);
  assert.equal(n, meta.partitions[place], `${path} rows differ from meta.json`);
  const at = 8 + 16 * np;
  const employer = new Uint32Array(file, at, n);
  const group = new Uint32Array(file, at + 4 * n, n);
  const minute = new Uint16Array(file, at + 8 * n, n);
  const town = new Uint16Array(file, at + 10 * n, n);
  const flags = new Uint8Array(file, at + 12 * n, n);
  const perEmployer = new Map();
  for (let row = 0; row < n; row++) {
    assert.ok(employer[row] < employers.length && group[row] < meta.rows && minute[row] <= 43_200 && town[row] <= np && (flags[row] & 7) <= 5,
      `${path} row ${row} is out of range`);
    perEmployer.set(employer[row], (perEmployer.get(employer[row]) ?? 0) + 1);
  }
  for (const [id, count] of perEmployer) {
    assert.equal(employers[id].partitions[place]?.[0], count, `employer ${id} has another count in ${path}`);
  }

  for (let bucket = 0; bucket < 16; bucket++) {
    const words = need(`w/${place}/${bucket}.bin`);
    const data = buffer(words);
    const k = new Uint32Array(data, 0, 1)[0];
    assert.ok(data.byteLength % 4 === 0 && data.byteLength >= 8 + 12 * k, `${words} length`);
    const hashes = new Uint32Array(data, 4, k);
    const checks = new Uint32Array(data, 4 + 4 * k, k);
    const offsets = new Uint32Array(data, 4 + 8 * k, k + 1);
    const rows = new Uint32Array(data, 8 + 12 * k);
    assert.ok(offsets[0] === 0 && offsets[k] === rows.length, `${words} offsets`);
    for (let i = 0; i < k; i++) {
      // Words sharing the first hash are neighbours, in order of the check hash.
      const ordered = i === 0 || hashes[i - 1] < hashes[i] || (hashes[i - 1] === hashes[i] && checks[i - 1] < checks[i]);
      assert.ok(hashes[i] % 16 === bucket && ordered && offsets[i] < offsets[i + 1], `${words} word ${i}`);
      for (let j = offsets[i]; j < offsets[i + 1]; j++) {
        assert.ok(rows[j] < n && (j === offsets[i] || rows[j - 1] < rows[j]), `${words} rows of word ${i}`);
      }
    }
  }

  for (let chunk = 0; chunk * 200 < n; chunk++) {
    const jobs = need(`r/${place}/${chunk}.bin`);
    const list = records(jobs);
    assert.equal(list.length, Math.min(200, n - chunk * 200), `${jobs} rows`);
    for (const record of list) {
      const [title, name, location, date, pay, from, url, postings, also, earlier, towns, states, ...rest] = record;
      const [seen, own] = [rest.slice(0, 3), rest[3]];
      assert.ok(record.length === 16 && DATE.test(date) && (own === 0 || own === null || DATE.test(own)) && [title, name, location, pay, from, url].every(isText) && url !== "" &&
        Number.isInteger(postings) && postings >= 1 && Array.isArray(also) && also.length === Math.min(3, postings - 1) && also.every(isText) &&
        (earlier === null || isCount(earlier)) && isCount(towns) && isCount(states) && seen.every((value) => [0, 1, 2].includes(value)),
        `${jobs} has a bad record`);
    }
    // A title the input rules accept, to search for below.
    if (!samples.has(place)) {
      const found = list.find(([title]) => [...title].length <= 80 && wordsOf(title).length > 0 && new Set(wordsOf(title)).size <= 8);
      if (found) samples.set(place, found[0]);
    }
  }
}

for (let bucket = 0; bucket < 64; bucket++) {
  const path = need(`a/${bucket}.json`);
  for (const [key, related] of Object.entries(JSON.parse(read(path)))) {
    assert.ok(hash(key) % 64 === bucket && Array.isArray(related) && related.length <= 12 && related.every(isText), `${path} ${key}`);
  }
}
const extra = files.filter((path) => !expected.has(path));
assert.equal(extra.length, 0, `unexpected files: ${extra.slice(0, 5).join(", ")}`);

// Real searches, at the time of the build so that every row is inside 30 days.
const ctx = {
  assets: { read: async (path) => (present.has(path) ? buffer(path) : null) },
  clock: { now: () => Date.parse(meta.built_at) },
};
const sizes = (a, b) => meta.partitions[b] - meta.partitions[a];
// A partition too large for one search is refused by rule, which does not make the build invalid.
for (const place of samples.keys()) if (meta.partitions[place] > 210_000) samples.delete(place);
const largest = [...samples.keys()].sort(sizes).slice(0, 3);
for (const [place, title] of samples) {
  const found = await searchJobs(parseInput("search_jobs", { titles: [title], states: [place], days: 30 }), ctx);
  assert.ok(found.counts.matches >= 1 && found.jobs.length >= 1, `search for ${JSON.stringify(title)} in ${place} found nothing`);
}
for (const place of largest) {
  const title = samples.get(place);
  const found = await findEmployers(parseInput("find_employers", { titles: [title], states: [place], days: 30 }), ctx);
  assert.ok(found.employers.length >= 1, `no employer for ${JSON.stringify(title)} in ${place}`);
}
if (largest.length === 0) console.log("no job to search for: only the files were checked");
else await relatedTitles(parseInput("related_titles", { titles: [samples.get(largest[0])] }), ctx);

console.log(`valid: ${meta.build_id}, ${meta.rows} rows, ${files.length} files, ${samples.size} places searched`);
