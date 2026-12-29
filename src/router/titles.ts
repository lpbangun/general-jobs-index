// related_titles (contract sections 1 and 3): other O*NET titles of the same occupations.
import type { TitlesInput } from "./input";
import { common, loadMeta, readText, unavailable, type Context } from "./index-reader";
import type { TitlesResult } from "./types";
import { hash, wordsOf } from "./words";

const TITLE_BUCKETS = 64;

function skipSpace(text: string, at: number): number {
  while (" \t\r\n".includes(text[at] ?? "x")) at++;
  return at;
}

/**
 * The list under one key of a bucket file. Only that list is parsed, as whole files cost too much CPU.
 * Keys are plain words, and inside JSON text a quote is always escaped, so `"key"` before a colon can only be the key itself.
 */
function listUnder(text: string, key: string, path: string): string[] {
  const label = `"${key}"`;
  let start = -1;
  for (let at = text.indexOf(label); at >= 0 && start < 0; at = text.indexOf(label, at + 1)) {
    const next = skipSpace(text, at + label.length);
    if (text[next] === ":") start = skipSpace(text, next + 1);
  }
  if (start < 0) return [];
  let quoted = false;
  let end = start;
  for (; end < text.length; end++) {
    const c = text[end];
    if (c === "\\") end++;
    else if (c === '"') quoted = !quoted;
    else if (c === "]" && !quoted) break;
  }
  let list: unknown;
  try {
    list = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw unavailable(path);
  }
  if (!Array.isArray(list) || !list.every((title) => typeof title === "string")) throw unavailable(path);
  return list;
}

export async function relatedTitles(input: TitlesInput, ctx: Context): Promise<TitlesResult> {
  const meta = await loadMeta(ctx);
  const keys = input.titles.map((title) => wordsOf(title).join(" "));
  const pathOf = (key: string) => `a/${hash(key) % TITLE_BUCKETS}.json`;
  const paths = [...new Set(keys.map(pathOf))];
  const files = await Promise.all(paths.map((path) => readText(ctx, path)));
  const titles = input.titles.map((title, i) => {
    const path = pathOf(keys[i]!);
    return { title, related: listUnder(files[paths.indexOf(path)]!, keys[i]!, path) };
  });
  const next_step = titles.some((one) => one.related.length > 0)
    ? "Choose the related titles that fit the person and call search_jobs with them."
    : "No related titles are known: try the usual name of the occupation, or call search_jobs with the titles as they are.";
  return { titles, ...common(meta, ctx.clock, next_step) };
}
