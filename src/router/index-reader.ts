// Reads the published index files (contract section 1). They are data from outside: every length and
// offset is checked before use, and a file that does not add up is `unavailable`, never a crash.
import { RouterError, type AssetReader, type Clock, type Common, type Place } from "./types";
import { PARTITIONS } from "./input";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const META_FOR = 60_000;
const STALE_AFTER = 3 * DAY;
export const WORD_BUCKETS = 16;
export const LAST_MINUTE = 30 * 24 * 60;

/** Index files read by one call. Limits: 1 meta, 29 index, 15 row or employer files. */
export interface Reads { meta: number; index: number; rows: number }
export interface Context { assets: AssetReader; clock: Clock; reads?: Reads }

export interface Meta {
  build_id: string;
  built_at: string;
  source_snapshot_at: string;
  earlier_since: string;
  rows: number;
  partitions: Record<Place, number>;
  /** `built_at` minus 30 days, in milliseconds: minute 0 of the index. */
  start: number;
}

export function unavailable(what: string): RouterError {
  return new RouterError(
    "unavailable",
    `The job index could not be read (${what}).`,
    "Try again in a minute; if it still fails, use search_recipes and your own web tools.",
  );
}

async function read(ctx: Context, kind: keyof Reads, path: string): Promise<ArrayBuffer> {
  if (ctx.reads) ctx.reads[kind]++;
  let file: ArrayBuffer | null;
  try {
    file = await ctx.assets.read(path);
  } catch {
    file = null;
  }
  if (!file) throw unavailable(path);
  return file;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function parse(bytes: ArrayBuffer | Uint8Array, path: string): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw unavailable(path);
  }
}

// --- meta.json -------------------------------------------------------------------------------------

// Cloudflare ties ASSETS to a Worker version, so an isolate only ever sees the files of its own build: after a deploy
// new calls go to new isolates, and a call under way finishes on the old files. The cache belongs to the reader object, so
// the server should keep one reader per isolate. Where files are replaced under a running reader (a local folder), a cached
// meta.json can be up to 60 seconds behind; readColumns then sees another row count, forgets it, and answers `unavailable`.
const cache = new WeakMap<AssetReader, { meta: Meta; at: number }>();

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

export async function loadMeta(ctx: Context): Promise<Meta> {
  const now = ctx.clock.now();
  const kept = cache.get(ctx.assets);
  if (kept && now >= kept.at && now - kept.at < META_FOR) return kept.meta;

  const raw = parse(await read(ctx, "meta", "meta.json"), "meta.json") as Meta | null;
  const built = Date.parse(raw?.built_at ?? "");
  if (
    !raw || typeof raw.build_id !== "string" || !/^\d{8}T\d{6}-[0-9a-f]{12}$/.test(raw.build_id) || Number.isNaN(built) ||
    Number.isNaN(Date.parse(raw.source_snapshot_at)) || Number.isNaN(Date.parse(raw.earlier_since)) || !isCount(raw.rows) || !raw.partitions ||
    !PARTITIONS.every((place) => isCount(raw.partitions[place]) && raw.partitions[place] <= raw.rows)
  ) {
    throw unavailable("meta.json");
  }
  const meta: Meta = { ...raw, start: built - 30 * DAY };
  cache.set(ctx.assets, { meta, at: now });
  return meta;
}

/** The fields every answer has. */
export function common(meta: Meta, clock: Clock, next_step: string): Common {
  const age = clock.now() - Date.parse(meta.source_snapshot_at);
  const shared: Common = { next_step, index_built_at: meta.built_at, source_snapshot_at: meta.source_snapshot_at };
  if (age > STALE_AFTER) {
    shared.stale_warning =
      `The job data was last collected on ${meta.source_snapshot_at.slice(0, 10)}, ${Math.floor(age / DAY)} days ago: ` +
      "newer jobs are missing and some listed jobs may be closed.";
  }
  return shared;
}

/** The first index minute that is within `days` of now, inclusive. */
export function firstMinute(meta: Meta, now: number, days: number): number {
  return Math.min(LAST_MINUTE + 1, Math.max(0, Math.ceil((now - days * DAY - meta.start) / MINUTE)));
}

/** An index minute as the row files write a date. */
export function minuteText(meta: Meta, minute: number, dateOnly: boolean): string {
  const text = new Date(meta.start + minute * MINUTE).toISOString();
  return dateOnly ? text.slice(0, 10) : `${text.slice(0, 16)}Z`;
}

// --- c/<P>.bin -------------------------------------------------------------------------------------

export interface Columns {
  n: number;
  placeHash: Uint32Array;
  placeCheck: Uint32Array;
  latLon: Float32Array;
  employer: Uint32Array;
  group: Uint32Array;
  minute: Uint16Array;
  place: Uint16Array;
  flags: Uint8Array;
}

export async function readColumns(ctx: Context, meta: Meta, partition: Place): Promise<Columns> {
  const path = `c/${partition}.bin`;
  const file = await read(ctx, "index", path);
  if (file.byteLength < 8) throw unavailable(path);
  const [n, np] = new Uint32Array(file, 0, 2) as unknown as [number, number];
  // With this exact length every column below starts on a multiple of its own element size.
  if (file.byteLength !== 8 + 16 * np + 13 * n) throw unavailable(path);
  if (n !== meta.partitions[partition]) {
    cache.delete(ctx.assets);
    throw unavailable(`${path} is of another build`);
  }
  const rows = 8 + 16 * np;
  return {
    n,
    placeHash: new Uint32Array(file, 8, np),
    placeCheck: new Uint32Array(file, 8 + 4 * np, np),
    latLon: new Float32Array(file, 8 + 8 * np, 2 * np),
    employer: new Uint32Array(file, rows, n),
    group: new Uint32Array(file, rows + 4 * n, n),
    minute: new Uint16Array(file, rows + 8 * n, n),
    place: new Uint16Array(file, rows + 10 * n, n),
    flags: new Uint8Array(file, rows + 12 * n, n),
  };
}

// --- w/<P>/<bucket>.bin ----------------------------------------------------------------------------

export interface WordFile { path: string; hashes: Uint32Array; checks: Uint32Array; offsets: Uint32Array; rows: Uint32Array }

export async function readWords(ctx: Context, partition: Place, bucket: number): Promise<WordFile> {
  const path = `w/${partition}/${bucket}.bin`;
  const file = await read(ctx, "index", path);
  const size = file.byteLength;
  if (size < 8 || size % 4 !== 0) throw unavailable(path);
  const k = new Uint32Array(file, 0, 1)[0]!;
  const head = 8 + 12 * k;
  if (size < head || new Uint32Array(file, head - 4, 1)[0] !== (size - head) / 4) throw unavailable(path);
  return {
    path,
    hashes: new Uint32Array(file, 4, k),
    checks: new Uint32Array(file, 4 + 4 * k, k),
    offsets: new Uint32Array(file, 4 + 8 * k, k + 1),
    rows: new Uint32Array(file, head, (size - head) / 4),
  };
}

const NO_ROWS = new Uint32Array(0);

/** The rows, ascending, whose title has the word. Both hashes must agree. */
export function rowsOf(file: WordFile, hash: number, check: number, n: number): Uint32Array {
  const { hashes, offsets, rows } = file;
  let low = 0;
  let high = hashes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (hashes[middle]! < hash) low = middle + 1;
    else high = middle;
  }
  while (hashes[low] === hash && file.checks[low] !== check) low++; // words sharing the first hash are neighbours
  if (hashes[low] !== hash) return NO_ROWS;
  const start = offsets[low]!;
  const end = offsets[low + 1]!;
  if (start >= end || end > rows.length || rows[end - 1]! >= n) throw unavailable(file.path);
  return rows.subarray(start, end);
}

// --- r/<P>/<n>.bin and e/<n>.bin -------------------------------------------------------------------

export type Framed = (index: number) => unknown;

/** A file of JSON records; the result reads one of them. */
export async function readRecords(ctx: Context, path: string): Promise<Framed> {
  const file = await read(ctx, "rows", path);
  if (file.byteLength < 8) throw unavailable(path);
  const count = new Uint32Array(file, 0, 1)[0]!;
  const head = 8 + 4 * count;
  if (file.byteLength < head) throw unavailable(path);
  const offsets = new Uint32Array(file, 4, count + 1);
  if (head + offsets[count]! !== file.byteLength) throw unavailable(path);
  return (index) => {
    const start = offsets[index];
    const end = offsets[index + 1];
    if (start === undefined || end === undefined || start > end || head + end > file.byteLength) throw unavailable(path);
    return parse(new Uint8Array(file, head + start, end - start), path);
  };
}

// --- a/<bucket>.json -------------------------------------------------------------------------------

export async function readText(ctx: Context, path: string): Promise<string> {
  const file = await read(ctx, "index", path);
  try {
    return decoder.decode(file);
  } catch {
    throw unavailable(path);
  }
}
