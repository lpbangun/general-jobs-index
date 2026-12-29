// find_employers (contract section 3): the same matching as search_jobs, grouped by employer and partition.
import type { EmployersInput } from "./input";
import { common, firstMinute, loadMeta, minuteText, readRecords, unavailable, type Context, type Meta } from "./index-reader";
import { DATE_ONLY, NO_TITLE_STEP, findMatches, notCovered, wider, type Part } from "./search";
import type { EmployersResult } from "./types";

const EMPLOYERS_PER_FILE = 100;

interface Pair { part: Part; employer: number; matches: number; newestRow: number; minute: number }

/** Most matches, then newest match, then employer number. Partitions are visited in order, which settles the last tie. */
function comesBefore(a: Pair, b: Pair): boolean {
  if (a.matches !== b.matches) return a.matches > b.matches;
  if (a.minute !== b.minute) return a.minute > b.minute;
  return a.part === b.part && a.employer < b.employer;
}

function highestEmployer({ rows, columns: { employer } }: Part): number {
  let highest = 0;
  for (let i = 0; i < rows.length; i++) {
    const id = employer[rows[i]!]!;
    if (id > highest) highest = id;
  }
  return highest;
}

/** Counts each employer's matches and finds its newest. Returns the employers met, each once. */
function countEmployers({ rows, columns: { employer, minute } }: Part, counts: Uint32Array, newest: Uint32Array): Uint32Array {
  const met = new Uint32Array(rows.length);
  let found = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const id = employer[row]!;
    if (counts[id] === 0) {
      met[found++] = id;
      newest[id] = row;
    } else if (minute[row]! > minute[newest[id]!]!) {
      newest[id] = row;
    }
    counts[id]!++;
  }
  return met.subarray(0, found);
}

function topPairs(meta: Meta, parts: Part[], limit: number): Pair[] {
  const top: Pair[] = [];
  for (const part of parts) {
    const highest = highestEmployer(part);
    // Every employer has at least one row, so a larger number means a damaged file.
    if (highest > meta.rows) throw unavailable("an employer number is out of range");
    const counts = new Uint32Array(highest + 1);
    const newest = new Uint32Array(highest + 1);
    const met = countEmployers(part, counts, newest);
    for (let i = 0; i < met.length; i++) {
      const employer = met[i]!;
      const matches = counts[employer]!;
      if (top.length === limit && matches < top[limit - 1]!.matches) continue;
      const newestRow = newest[employer]!;
      const pair: Pair = { part, employer, matches, newestRow, minute: part.columns.minute[newestRow]! };
      let at = top.length;
      while (at > 0 && comesBefore(pair, top[at - 1]!)) at--;
      top.splice(at, 0, pair);
      if (top.length > limit) top.pop();
    }
  }
  return top;
}

interface EmployerRecord { name: string; jobs_link: string | null; partitions: Record<string, [number, string]> }

function describe(record: unknown, pair: Pair, meta: Meta, path: string): EmployersResult["employers"][number] {
  const { name, jobs_link, partitions } = (record ?? {}) as Partial<EmployerRecord>;
  const state = pair.part.place;
  const own = partitions?.[state];
  if (typeof name !== "string" || !(jobs_link === null || typeof jobs_link === "string") ||
    !Array.isArray(own) || typeof own[0] !== "number" || typeof own[1] !== "string") {
    throw unavailable(path);
  }
  return {
    name,
    state,
    matching_jobs: pair.matches,
    newest_match: minuteText(meta, pair.minute, (pair.part.columns.flags[pair.newestRow]! & DATE_ONLY) !== 0),
    rows_in_state: own[0],
    jobs_link,
    summary: own[1],
  };
}

export async function findEmployers(input: EmployersInput, ctx: Context): Promise<EmployersResult> {
  const meta = await loadMeta(ctx);
  const matches = await findMatches(ctx, meta, input, firstMinute(meta, ctx.clock.now(), input.days), false);
  const top = topPairs(meta, matches.parts, input.limit);

  const pathOf = (pair: Pair) => `e/${Math.floor(pair.employer / EMPLOYERS_PER_FILE)}.bin`;
  const paths = [...new Set(top.map(pathOf))];
  const files = await Promise.all(paths.map((path) => readRecords(ctx, path)));
  const employers = top.map((pair) => {
    const path = pathOf(pair);
    return describe(files[paths.indexOf(path)]!(pair.employer % EMPLOYERS_PER_FILE), pair, meta, path);
  });

  const missing = notCovered(meta, input, matches.townUnknown);
  const near = input.near;
  if (near && input.states.length > 1) missing.push(`near applies to ${near.state} only; the other places are not limited by distance`);
  let next_step = "Call search_jobs with the same titles and states to see the jobs, and give the person the jobs_link of employers that suit them.";
  if (employers.length === 0) {
    next_step = matches.titleExists
      ? `Employers with these titles exist but the filters left none: ${wider(input) || "call related_titles for other titles"}.`
      : NO_TITLE_STEP;
  }
  return { employers, not_covered: missing, ...common(meta, ctx.clock, next_step) };
}
