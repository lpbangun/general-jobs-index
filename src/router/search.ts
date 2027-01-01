// search_jobs, and the matching that find_employers shares (contract sections 2, 3 and 9).
// The free plan allows 10 ms of CPU, so rows are only touched through typed arrays and never sorted.
import { PARTITIONS, type NearInput, type SearchInput } from "./input";
import {
  LAST_MINUTE, WORD_BUCKETS, common, firstMinute, loadMeta, readColumns, readRecords, readWords, rowsOf, unavailable,
  type Columns, type Context, type Framed, type Meta, type WordFile,
} from "./index-reader";
import { milesBetween, normaliseTown } from "./towns";
import { RouterError, type Detail, type Job, type JobType, type Place, type SearchResult } from "./types";
import { checkHash, hash, wordsOf } from "./words";

const MAX_INDEX_READS = 29;
const MAX_ROWS = 210_000;
const MAX_ROW_FILES = 15;
const MAX_LOOKED_AT = 2000;
const ROWS_PER_FILE = 200;
const HELD_BACK_SHOWN = 10;
const FEW = 10;

const TYPES = ["not stated", "full", "part", "contract", "temporary", "intern"] as const;
const REMOTE = 8;
const HYBRID = 16;
export const DATE_ONLY = 32;
const REDATED = 64;
const INFERRED = 128;

const TITLE_BITS = 63; // one bit per title in a row's mark
const EXCLUDED = 128;

export interface Filters {
  titles: string[];
  states: Place[];
  near?: NearInput;
  type?: JobType;
  type_strict?: boolean;
  exclude_title_words?: string[];
}

/** One partition with its matching row numbers, ascending. */
export interface Part { place: Place; columns: Columns; rows: Uint32Array }

export interface Matches {
  /** In partition order. */
  parts: Part[];
  total: number;
  byTitle: number[];
  perMinute: Uint32Array;
  typeNotStated: number;
  townUnknown: number;
  /** Some job has a searched title, whatever the other filters say. */
  titleExists: boolean;
}

interface Word { hash: number; check: number; bucket: number }
interface Plan { titles: Word[][]; excluded: Word[]; buckets: number[]; states: Place[] }

const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
// not toLocaleString: loading its language data alone takes over 10 ms of CPU
const number = (value: number) => String(value).replace(/\B(?=(\d{3})+$)/g, ",");
export const jobs = (count: number) => `${number(count)} ${count === 1 ? "job" : "jobs"}`;

/** Hashes the words and applies the size rule, before any index file is read. */
function plan(meta: Meta, filters: Filters): Plan {
  const toWord = (word: string): Word => {
    const h = hash(word);
    return { hash: h, check: checkHash(word), bucket: h % WORD_BUCKETS };
  };
  const titles = filters.titles.map((title) => [...new Set(wordsOf(title))].map(toWord));
  const excluded = (filters.exclude_title_words ?? []).flatMap(wordsOf).map(toWord);
  const buckets = [...new Set([...titles.flat(), ...excluded].map((word) => word.bucket))];

  const reads = (states: Place[]) => states.length * (1 + buckets.length);
  const rows = (states: Place[]) => states.reduce((sum, state) => sum + meta.partitions[state]!, 0);
  const fits = (states: Place[]) => reads(states) <= MAX_INDEX_READS && rows(states) <= MAX_ROWS;
  if (!fits(filters.states)) {
    const groups: Place[][] = [];
    for (const state of filters.states) {
      const last = groups.at(-1);
      if (last && fits([...last, state])) last.push(state);
      else groups.push([state]);
    }
    const steps = groups.map((group) => (group.length === 1 ? `${group[0]} alone` : listed(group)));
    throw new RouterError(
      "split_request",
      `This search is too large for one call: it needs ${reads(filters.states)} index files (at most ${MAX_INDEX_READS}) ` +
        `over ${jobs(rows(filters.states))} (at most ${number(MAX_ROWS)}).`,
      `Send the same search in parts: search ${steps.join(", then ")}` +
        `${filters.near ? `, giving near only where ${filters.near.state} is searched` : ""}.`,
    );
  }
  return { titles, excluded, buckets, states: PARTITIONS.filter((place) => filters.states.includes(place)) };
}

/** Rows in both ascending lists; `a` is the shorter. */
function intersect(a: Uint32Array, b: Uint32Array): Uint32Array {
  const out = new Uint32Array(a.length);
  const jump = b.length > 16 * a.length;
  const end = b.length;
  let found = 0;
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    const row = a[i]!;
    if (jump) {
      let high = end;
      while (j < high) {
        const middle = (j + high) >>> 1;
        if (b[middle]! < row) j = middle + 1;
        else high = middle;
      }
    } else {
      while (j < end && b[j]! < row) j++;
    }
    if (j === end) break;
    if (b[j] === row) out[found++] = row;
  }
  return out.subarray(0, found);
}

function setBit(marks: Uint8Array, rows: Uint32Array, bit: number): void {
  for (let i = 0; i < rows.length; i++) marks[rows[i]!]! |= bit;
}

/** Per row a bit for each title it matches, and one for an excluded word. */
function markRows(query: Plan, files: (WordFile | undefined)[], n: number): Uint8Array {
  const marks = new Uint8Array(4 * Math.ceil(n / 4)); // whole fours, for titledRows
  const lookUp = (word: Word) => rowsOf(files[word.bucket]!, word.hash, word.check, n);
  query.titles.forEach((words, t) => {
    const lists = words.map(lookUp).sort((a, b) => a.length - b.length);
    let rows = lists[0]!;
    for (let i = 1; i < lists.length && rows.length > 0; i++) rows = intersect(rows, lists[i]!);
    setBit(marks, rows, 1 << t);
  });
  for (const word of query.excluded) setBit(marks, lookUp(word), EXCLUDED);
  return marks;
}

/** 1 for each place number (1 + position) within reach. */
function placesNear(columns: Columns, near: NearInput): Uint8Array {
  const { placeHash, placeCheck, latLon } = columns;
  const key = normaliseTown(near.town);
  const h = hash(key);
  const g = checkHash(key);
  const count = placeHash.length;
  let town = 0;
  while (town < count && (placeHash[town] !== h || placeCheck[town] !== g)) town++;
  if (town === count) {
    throw new RouterError(
      "bad_input",
      `near.town: no town called ${JSON.stringify(near.town)} is known in ${near.state}.`,
      `Use a larger town near it in ${near.state}, or leave out near to search the whole state.`,
    );
  }
  const lat = latLon[2 * town]!;
  const lon = latLon[2 * town + 1]!;
  const degrees = near.miles / 69 + 0.01; // a degree of latitude is 69.09 miles, so this only skips places out of reach
  const inside = new Uint8Array(count + 1);
  for (let i = 0; i < count; i++) {
    const other = latLon[2 * i]!;
    if (other - lat > degrees || lat - other > degrees) continue;
    if (milesBetween(lat, lon, other, latLon[2 * i + 1]!) <= near.miles) inside[i + 1] = 1;
  }
  return inside;
}

interface Tally { byMask: Uint32Array; perMinute: Uint32Array; typeNotStated: number; titleExists: boolean }

/**
 * Rows with a searched title, no excluded word and a late enough minute, ascending. Loops here are short and
 * separate on purpose: a new isolate runs them slowly at first, and small ones become fast sooner.
 */
function titledRows(marks: Uint8Array, minute: Uint16Array, cutoff: number, tally: Tally): Uint32Array {
  const fours = new Uint32Array(marks.buffer); // four rows at a time, as most have no mark
  const kept = new Uint32Array(marks.length);
  let found = 0;
  let titled = 0;
  for (let i = 0; i < fours.length; i++) {
    if (fours[i] === 0) continue;
    for (let row = 4 * i; row < 4 * i + 4; row++) {
      const mark = marks[row]!;
      titled |= mark;
      if (mark !== 0 && mark < EXCLUDED && minute[row]! >= cutoff) kept[found++] = row;
    }
  }
  if ((titled & TITLE_BITS) !== 0) tally.titleExists = true;
  return kept.subarray(0, found);
}

/** Keeps, in place, the rows of the wanted type. */
function keepType(rows: Uint32Array, flags: Uint8Array, type: number, strict: boolean): Uint32Array {
  let found = 0;
  for (let i = 0; i < rows.length; i++) {
    const stated = flags[rows[i]!]! & 7;
    if (stated === type || (stated === 0 && !strict)) rows[found++] = rows[i]!;
  }
  return rows.subarray(0, found);
}

/** Keeps, in place, the rows of towns within reach. Returns them and, in a new array, the rows without a known town. */
function splitByTown(rows: Uint32Array, place: Uint16Array, inside: Uint8Array): { near: Uint32Array; townless: Uint32Array } {
  const townless = new Uint32Array(rows.length);
  let found = 0;
  let without = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const town = place[row]!;
    if (town === 0) townless[without++] = row;
    else if (inside[town] === 1) rows[found++] = row;
  }
  return { near: rows.subarray(0, found), townless: townless.subarray(0, without) };
}

/** Keeps, in place, the jobs not matched in an earlier partition. `matched` has one bit per job number. */
function keepNew(rows: Uint32Array, group: Uint32Array, matched: Uint8Array): Uint32Array {
  let found = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const id = group[row]!;
    const at = id >>> 3;
    const bit = 1 << (id & 7);
    if (at >= matched.length) throw unavailable("a job number is out of range");
    if ((matched[at]! & bit) !== 0) continue;
    matched[at]! |= bit;
    rows[found++] = row;
  }
  return rows.subarray(0, found);
}

function countRows(rows: Uint32Array, marks: Uint8Array, columns: Columns, tally: Tally): void {
  const { byMask, perMinute } = tally;
  const { minute } = columns;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const at = minute[row]!;
    if (at > LAST_MINUTE) throw unavailable("a date is out of range");
    byMask[marks[row]!]!++;
    perMinute[at]!++;
  }
}

function countNotStated(rows: Uint32Array, flags: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < rows.length; i++) if ((flags[rows[i]!]! & 7) === 0) count++;
  return count;
}

/**
 * All matches of the filters from minute `cutoff` on. With `oncePerGroup`, a job that matched in an
 * earlier partition is dropped from later ones.
 */
export async function findMatches(ctx: Context, meta: Meta, filters: Filters, cutoff: number, oncePerGroup: boolean): Promise<Matches> {
  const query = plan(meta, filters);
  const read = await Promise.all(
    query.states.map((place) =>
      Promise.all([readColumns(ctx, meta, place), Promise.all(query.buckets.map((bucket) => readWords(ctx, place, bucket)))]),
    ),
  );

  const tally: Tally = {
    byMask: new Uint32Array(TITLE_BITS + 1), perMinute: new Uint32Array(LAST_MINUTE + 1),
    typeNotStated: 0, titleExists: false,
  };
  const type = filters.type ? TYPES.indexOf(filters.type) : 0;
  const matched = oncePerGroup && query.states.length > 1 ? new Uint8Array((meta.rows >>> 3) + 1) : null;
  let townless: { rows: Uint32Array; group: Uint32Array } | null = null;
  const parts: Part[] = [];
  for (const [columns, words] of read) {
    const place = query.states[parts.length]!;
    const files: (WordFile | undefined)[] = new Array(WORD_BUCKETS).fill(undefined);
    query.buckets.forEach((bucket, i) => (files[bucket] = words[i]));
    const inside = filters.near?.state === place ? placesNear(columns, filters.near) : null;
    const marks = markRows(query, files, columns.n);

    let rows = titledRows(marks, columns.minute, cutoff, tally);
    if (type !== 0) rows = keepType(rows, columns.flags, type, filters.type_strict === true);
    if (inside) {
      const split = splitByTown(rows, columns.place, inside);
      rows = split.near;
      townless = { rows: split.townless, group: columns.group };
    }
    if (matched) rows = keepNew(rows, columns.group, matched);
    countRows(rows, marks, columns, tally);
    if (type !== 0) tally.typeNotStated += countNotStated(rows, columns.flags);
    parts.push({ place, columns, rows });
  }

  // A job without a known town may be found in another partition, and then it is not left out.
  if (townless && matched) townless.rows = keepNew(townless.rows, townless.group, matched);

  const byTitle = filters.titles.map((_, t) => tally.byMask.reduce((sum, count, mask) => (mask & (1 << t) ? sum + count : sum), 0));
  return {
    parts,
    total: parts.reduce((sum, part) => sum + part.rows.length, 0),
    byTitle,
    perMinute: tally.perMinute,
    typeNotStated: tally.typeNotStated,
    townUnknown: townless?.rows.length ?? 0,
    titleExists: tally.titleExists,
  };
}

interface Slice { part: Uint8Array; row: Uint32Array }

/**
 * Places `from` to `from + size` of the full order: newest minute, then partition, then row number.
 * The counts per minute say where each minute starts, and rows are visited in partition and row order,
 * so each falls straight into its place. Uses up `perMinute`.
 */
function slice(matches: Matches, from: number, size: number): Slice {
  const { perMinute, parts } = matches;
  let before = 0;
  let newest = LAST_MINUTE;
  while (before + perMinute[newest]! <= from) before += perMinute[newest--]!;
  let oldest = newest;
  for (; ; oldest--) {
    const count = perMinute[oldest]!;
    perMinute[oldest] = before;
    before += count;
    if (before >= from + size) break;
  }
  const out: Slice = { part: new Uint8Array(size), row: new Uint32Array(size) };
  for (let p = 0; p < parts.length; p++) placeRows(parts[p]!, p, perMinute, oldest, newest, from, size, out);
  return out;
}

function placeRows(part: Part, p: number, next: Uint32Array, oldest: number, newest: number, from: number, size: number, out: Slice): void {
  const { rows, columns: { minute } } = part;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const at = minute[row]!;
    if (at < oldest || at > newest) continue;
    const slot = next[at]!++ - from;
    if (slot < 0 || slot >= size) continue;
    out.part[slot] = p;
    out.row[slot] = row;
  }
}

interface Cursor { cutoff: number; position: number }

const CURSOR = /^(\d{8}T\d{6}-[0-9a-f]{12})\.(\d{1,5})\.(\d{1,7})$/;
const badCursor = () =>
  new RouterError("bad_input", "cursor is not one this search returned.", "Send the search again without cursor to start from the first page.");

function readCursor(text: string, meta: Meta): Cursor {
  const found = CURSOR.exec(text);
  if (!found) throw badCursor();
  const cutoff = Number(found[2]);
  const position = Number(found[3]);
  if (cutoff > LAST_MINUTE || position < 1) throw badCursor();
  if (found[1] !== meta.build_id) {
    throw new RouterError(
      "index_changed", "The job index was updated after the page this cursor came from.",
      "Send the search again without cursor; jobs already shown may come back.",
    );
  }
  return { cutoff, position };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const DETAILS: readonly Detail[] = ["not checked", "stated", "not stated"];

function toJob(record: unknown, flags: number, path: string): Job {
  if (!Array.isArray(record)) throw unavailable(path);
  const [title, employer, place, date, pay, source, url, postings, also, earlier, towns, states, ...rest] = record as unknown[];
  const own = rest[3]; // 0: `date` is the employer's; else the date the employer gives, or null
  const [pay_seen, location, duties] = rest.slice(0, 3).map((value) => (isCount(value) ? DETAILS[value] : undefined));
  if (
    !isText(title) || !isText(employer) || !isText(place) || !isText(date) || !(own === 0 || own === null || isText(own)) || !isText(source) || !isText(url) ||
    !(pay === null || isText(pay)) || typeof postings !== "number" || !Array.isArray(also) || !also.every(isText) ||
    !(earlier === null || isCount(earlier)) || !isCount(towns) || !isCount(states) || !pay_seen || !location || !duties
  ) {
    throw unavailable(path);
  }
  return {
    title, employer, place, date,
    date_basis: own === 0 ? "posted" : "first_seen",
    posted: own === 0 ? date : own,
    date_only: (flags & DATE_ONLY) !== 0,
    redated: (flags & REDATED) !== 0,
    state_inferred: (flags & INFERRED) !== 0,
    remote: (flags & REMOTE) !== 0,
    hybrid: (flags & HYBRID) !== 0,
    type: TYPES[flags & 7] ?? "not stated",
    pay: pay || null,
    source, url, postings, also,
    earlier_postings: earlier,
    listed_in: { towns, states },
    details: { pay: pay_seen, location, duties },
  };
}

interface Page { jobs: Job[]; heldBack: SearchResult["held_back"]; position: number }

async function readPage(ctx: Context, matches: Matches, from: number, input: SearchInput): Promise<Page> {
  const size = Math.min(MAX_LOOKED_AT, matches.total - from);
  if (size <= 0) return { jobs: [], heldBack: [], position: from };
  const order = slice(matches, from, size);

  const paths: string[] = [];
  const picked: { file: number; index: number; flags: number; employer: number }[] = [];
  const employers = new Uint32Array(input.limit); // the page's employers in order of first job
  const shown = new Uint32Array(input.limit);
  const skipped = new Uint32Array(input.limit);
  let different = 0;
  let looked = 0;
  while (looked < size && picked.length < input.limit) {
    const { place, columns } = matches.parts[order.part[looked]!]!;
    const row = order.row[looked]!;
    const id = columns.employer[row]!;
    let e = 0;
    while (e < different && employers[e] !== id) e++;
    if (e < different && shown[e]! >= input.max_per_employer) {
      skipped[e]!++;
      looked++;
      continue;
    }
    const path = `r/${place}/${Math.floor(row / ROWS_PER_FILE)}.bin`;
    let file = paths.indexOf(path);
    if (file < 0) {
      if (paths.length === MAX_ROW_FILES) break;
      file = paths.push(path) - 1;
    }
    if (e === different) employers[different++] = id;
    shown[e]!++;
    picked.push({ file, index: row % ROWS_PER_FILE, flags: columns.flags[row]!, employer: e });
    looked++;
  }

  const files: Framed[] = await Promise.all(paths.map((path) => readRecords(ctx, path)));
  const found = picked.map((pick) => toJob(files[pick.file]!(pick.index), pick.flags, paths[pick.file]!));
  const heldBack = [...skipped.subarray(0, different)]
    .map((count, e) => ({ employer: found[picked.findIndex((pick) => pick.employer === e)]!.employer, count }))
    .filter((held) => held.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, HELD_BACK_SHOWN);
  return { jobs: found, heldBack, position: from + looked };
}

/** The two fixed sentences, and what else this search left out. */
export function notCovered(meta: Meta, filters: Filters, townUnknown: number): string[] {
  const sentences = [
    "LinkedIn, Indeed and other sites were not searched; see search_recipes",
    "SmartRecruiters employers, and postings with no date that we cannot show to be new, are not in the index",
  ];
  const unknown = meta.partitions.UNKNOWN!;
  if (!filters.states.includes("REMOTE")) sentences.push("Remote jobs that name no searched state were not searched; add REMOTE to states");
  if (!filters.states.includes("UNKNOWN") && unknown > 0) {
    sentences.push(`${jobs(unknown)} of any title whose state is not clear were not searched; add UNKNOWN to states`);
  }
  if (townUnknown > 0) sentences.push(`${jobs(townUnknown)} in ${filters.near!.state} matched but named no town we know, so near left them out`);
  return sentences;
}

/** What to change when the titles exist but the filters removed every job. */
export function wider(input: { near?: NearInput; days: number; type?: JobType; type_strict?: boolean; exclude_title_words?: string[] }): string {
  const changes: string[] = [];
  if (input.near) changes.push(input.near.miles < 100 ? "near.miles of up to 100" : "no near");
  if (input.days < 30) changes.push("days of 30");
  if (input.type) changes.push(input.type_strict ? "type_strict false" : "no type");
  if (input.exclude_title_words?.length) changes.push("fewer exclude_title_words");
  return changes.length === 0 ? "" : `search again with ${changes.join(" or ")}`;
}

export const NO_TITLE_STEP = "No job in these states has these titles: call related_titles for other titles, then search again with those that fit.";

function nextStep(input: SearchInput, matches: Matches, shown: number, left: number): string {
  const town = matches.townUnknown > 0 ? `search ${input.near!.state} without near to see ${jobs(matches.townUnknown)} that name no known town` : "";
  if (matches.total === 0) {
    if (!matches.titleExists) return NO_TITLE_STEP;
    const change = town || wider(input);
    return `Jobs with these titles exist but the filters left none: ${change || "call related_titles for other titles"}.`;
  }
  if (matches.total < FEW && left === 0) {
    return `Only ${jobs(matches.total)} matched: check them with check_jobs, then ${town || "call related_titles and search again with the titles that fit"}.`;
  }
  if (left > 0) {
    return shown === 0
      ? `Send the same search with cursor set to next_cursor for the next of ${jobs(left)} left.`
      : `Check the jobs you plan to show with check_jobs; for more of the ${jobs(left)} left, send the same search with cursor set to next_cursor.`;
  }
  return `Check the jobs you plan to show with check_jobs${town ? `, and ${town}` : ""}.`;
}

export async function searchJobs(input: SearchInput, ctx: Context): Promise<SearchResult> {
  const meta = await loadMeta(ctx);
  const cursor = input.cursor === undefined ? null : readCursor(input.cursor, meta);
  const cutoff = cursor?.cutoff ?? firstMinute(meta, ctx.clock.now(), input.days);
  const matches = await findMatches(ctx, meta, input, cutoff, true);
  if (cursor && cursor.position >= matches.total) throw badCursor();
  const page = await readPage(ctx, matches, cursor?.position ?? 0, input);
  const left = matches.total - page.position;

  const others = input.states.filter((state) => state !== input.near?.state);
  return {
    jobs: page.jobs,
    next_cursor: left > 0 ? `${meta.build_id}.${cutoff}.${page.position}` : null,
    earlier_postings_since: meta.earlier_since.slice(0, 10),
    counts: {
      matches: matches.total,
      by_title: input.titles.map((title, t) => ({ title, matches: matches.byTitle[t]! })),
      type_not_stated: matches.typeNotStated,
      town_unknown: matches.townUnknown,
      state_unknown_in_index: meta.partitions.UNKNOWN!,
    },
    held_back: page.heldBack,
    filters_not_applied: input.near && others.length > 0
      ? [{ filter: "near", reason: `it applies to ${input.near.state} only; jobs in ${listed(others)} are not limited by distance` }]
      : [],
    not_covered: notCovered(meta, input, matches.townUnknown),
    ...common(meta, ctx.clock, nextStep(input, matches, page.jobs.length, left)),
  };
}
