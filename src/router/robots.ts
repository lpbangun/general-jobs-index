// robots.txt as in RFC 9309, for one product token.

export interface Robots {
  rules: { allow: boolean; path: string }[];
  /** Seconds; 0 when the chosen group states none. */
  crawlDelay: number;
}

const encoder = new TextEncoder();

/** One spelling for both sides of a comparison: non-ASCII encoded, needless escapes decoded. */
function normal(path: string): string {
  return path
    .replace(/[^\x00-\x7f]+/g, (text) => [...encoder.encode(text)].map((byte) => `%${byte.toString(16)}`).join(""))
    .replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => {
      const character = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9._~-]/.test(character) ? character : `%${hex.toUpperCase()}`;
    });
}

export function parseRobots(text: string, token: string): Robots {
  const named: Robots = { rules: [], crawlDelay: 0 };
  const any: Robots = { rules: [], crawlDelay: 0 };
  let sawNamed = false;
  let targets: Robots[] = [];
  let naming = false; // the last group line was a user-agent line
  for (const line of text.replace(/^\ufeff/, "").split(/\r\n|\r|\n/)) {
    const bare = line.split("#", 1)[0]!;
    const colon = bare.indexOf(":");
    if (colon < 0) continue;
    const key = bare.slice(0, colon).trim().toLowerCase();
    const value = bare.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!naming) targets = [];
      naming = true;
      if (value === "*") targets.push(any);
      // The whole name, or the name with a version: a longer or malformed one is somebody else's.
      else if (/^([^\s/]*)(?:\/\S*)?$/.exec(value)?.[1]!.toLowerCase() === token.toLowerCase()) {
        targets.push(named);
        sawNamed = true;
      }
    } else if (key === "allow" || key === "disallow") {
      naming = false;
      if (value !== "") for (const group of targets) group.rules.push({ allow: key === "allow", path: normal(value) });
    } else if (key === "crawl-delay") {
      naming = false;
      const seconds = Number(value);
      if (seconds > 0) for (const group of targets) group.crawlDelay = Math.max(group.crawlDelay, seconds);
    }
  }
  return sawNamed ? named : any;
}

// `*` is any run, a final `$` pins the end. Plain searches, so a hostile pattern cannot backtrack.
function matches(pattern: string, path: string): boolean {
  const pinned = pattern.endsWith("$");
  const pieces = (pinned ? pattern.slice(0, -1) : pattern).split("*");
  const first = pieces.shift()!;
  if (!path.startsWith(first)) return false;
  let at = first.length;
  const last = pinned ? pieces.pop() : undefined;
  for (const piece of pieces) {
    const found = path.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  if (!pinned) return true;
  if (last === undefined) return at === path.length;
  return path.length - last.length >= at && path.endsWith(last);
}

/** Longest matching rule wins; allow wins a tie; no match allows. */
export function allowed(robots: Robots, path: string): boolean {
  const target = normal(path);
  let length = -1;
  let verdict = true;
  for (const rule of robots.rules) {
    if (rule.path.length < length || !matches(rule.path, target)) continue;
    verdict = rule.path.length === length ? verdict || rule.allow : rule.allow;
    length = rule.path.length;
  }
  return verdict;
}
