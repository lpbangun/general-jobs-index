// The warm-up (contract section 7): one tiny search over made-up rows when the Worker starts, so that V8 has
// read and compiled the search code before the first person's search. It runs outside a request, where Cloudflare
// allows no fetch, timer or random number, and stops the clock: everything here is in memory and the time is fixed.
import type { Context } from "./index-reader.ts";
import { PARTITIONS, parseInput } from "./input.ts";
import { searchJobs } from "./search.ts";
import { checkHash, hash, wordsOf } from "./words.ts";

const BUILT = "2026-01-31T00:00:00Z";
const STATE = "OH";
const TOWN = "warmtown";
const FULL_TIME = 1;
const ROWS = ["Warm Baker", "Warm Baker Helper", "Warm Baker Manager"].map((title, i) => ({ title, minute: 43_000 - i, employer: i }));

const encoder = new TextEncoder();
const u32 = (...values: number[]) => new Uint32Array(values);
const u16 = (...values: number[]) => new Uint16Array(values);

function join(...parts: ArrayBufferView[]): ArrayBuffer {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), at);
    at += part.byteLength;
  }
  return bytes.buffer;
}

/** Where each of the lists starts once they are joined, and the end. */
const starts = (lists: ArrayLike<unknown>[]) => lists.reduce<number[]>((all, list) => [...all, all.at(-1)! + list.length], [0]);

/** The made-up index file of this name, laid out as contract section 1 says. */
function madeUpFile(path: string): ArrayBuffer {
  const [kind, , last] = path.split("/");
  if (kind === "meta.json") {
    const partitions = Object.fromEntries(PARTITIONS.map((place) => [place, place === STATE ? ROWS.length : 0]));
    return join(encoder.encode(JSON.stringify({
      build_id: "20260131T000000-000000000000", built_at: BUILT, source_snapshot_at: BUILT, earlier_since: BUILT, rows: ROWS.length, partitions,
    })));
  }
  if (kind === "c") {
    const numbers = ROWS.map((_, i) => i);
    return join(
      u32(ROWS.length, 1, hash(TOWN), checkHash(TOWN)), new Float32Array([40, -84]), u32(...numbers), u32(...numbers),
      u16(...ROWS.map((row) => row.minute)), u16(...ROWS.map(() => 1)), new Uint8Array(ROWS.length).fill(FULL_TIME),
    );
  }
  if (kind === "w") {
    const words = [...new Set(ROWS.flatMap((row) => wordsOf(row.title)))]
      .filter((word) => hash(word) % 16 === Number.parseInt(last!, 10))
      .sort((a, b) => hash(a) - hash(b));
    const lists = words.map((word) => ROWS.flatMap((row, i) => (wordsOf(row.title).includes(word) ? [i] : [])));
    return join(u32(words.length, ...words.map(hash), ...words.map(checkHash), ...starts(lists), ...lists.flat()));
  }
  const records = ROWS.map((row) => encoder.encode(JSON.stringify([row.title, "Warm Bakery", "Warmtown", "2026-01-30", "", "", "", 1, [], null, 1, 1, 0, 1, 2, 0])));
  return join(u32(records.length, ...starts(records)), ...records);
}

/** The answer to the made-up search, as JSON. */
export async function tinySearch(): Promise<string> {
  const ctx: Context = { assets: { read: async (path) => madeUpFile(path) }, clock: { now: () => Date.parse(BUILT) } };
  const input = parseInput("search_jobs", {
    titles: ["warm baker"], states: [STATE], near: { town: TOWN, state: STATE }, type: "full", exclude_title_words: ["manager"],
  });
  return JSON.stringify(await searchJobs(input, ctx));
}

/** Runs it only for its effect on V8. When it fails, the Worker serves just as well, only slower at first. */
export async function warmUp(search = tinySearch): Promise<void> {
  try {
    await search();
  } catch {
    // Nothing to do: the first real search compiles what it needs.
  }
}
