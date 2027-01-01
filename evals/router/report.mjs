// From saved attempts and judgments to scores, the bar, the summary choice and report.md. The script decides, not the judge.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { allowedPairs, SUMMARY_ARMS, personDir, readJson, readRounds, cutShort, sentCalls, textKey, totalTokens, TUNING_FILE, violations } from "./run.mjs";

const DAY = 86_400_000;

/** A date with no time counts as 12:00 UTC that day. */
export function parsePosted(value) {
  if (typeof value !== "string") return null;
  const found = /^(\d{4}-\d{2}-\d{2})(?:(T\d{2}:\d{2})(?::[0-5]\d(?:\.\d+)?)?Z)?$/.exec(value);
  if (!found) return null;
  const ms = Date.parse(`${found[1]}${found[2] ?? "T12:00"}Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== found[1] ? null : ms;
}

/** Seconds and their fractions are accepted and dropped. */
export const cutPosted = (value) => (typeof value === "string" ? value.replace(/(T\d{2}:\d{2}):\d{2}(\.\d+)?Z$/, "$1Z") : value);

export function checksOf(judgment, reference, recentDays = 14) {
  const posted = parsePosted(judgment.posted);
  // Posted after the reference time does not count, except a date alone on the reference time's own day (read as noon).
  const before = posted !== null && (posted <= Date.parse(reference) || judgment.posted === reference.slice(0, 10));
  const age = before ? Date.parse(reference) - posted : null;
  return {
    open: judgment.open === "yes",
    closed: judgment.open === "no",
    settled: judgment.open !== "unsettled",
    musts: judgment.open !== "unsettled" && !judgment.musts.some((m) => m.result === "conflicts"),
    silent: judgment.musts.filter((m) => m.result === "silent").map((m) => m.must),
    recent: judgment.open !== "unsettled" && age !== null && age <= recentDays * DAY,
    within48h: judgment.open !== "unsettled" && age !== null && age <= 2 * DAY,
  };
}

// The same opening

const TRACKING = /^(utm_.*|gh_src|lever-source|lever-origin|source|src|ref|referrer|refid|trk|trackingid|gclid|fbclid|msclkid|mc_cid|mc_eid)$/i;

export function withoutTracking(url) {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) if (TRACKING.test(key)) parsed.searchParams.delete(key);
    return parsed.href;
  } catch {
    return url;
  }
}

export function normalizeUrl(url) {
  try {
    const parsed = new URL(withoutTracking(url));
    parsed.searchParams.sort();
    // Only a fragment that is itself a route names another page.
    const hash = /^#[/!]/.test(parsed.hash) ? parsed.hash : "";
    // Scheme, host and port are all part of the address; only a redirect shows that two are one.
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${hash}`;
  } catch {
    return String(url);
  }
}

const hostOf = (url) => (URL.canParse(url) ? new URL(url).host : url);
/** Initials are one word however they are dotted: D.C., D. C. and DC. */
const initials = (value) => String(value ?? "").replace(/(?<![\p{L}\p{N}])(?:\p{L}\.\s?)+\p{L}(?![\p{L}\p{N}])/gu, (found) => found.replace(/[.\s]/g, ""));
const plain = (value) => textKey(initials(value));
const titleKey = (title) => textKey(initials(title), { signs: true });
export const employerKey = (name) => plain(name).replace(/^the (?=.)/, "").replace(/( (inc|llc|ltd|corp|corporation|co|company|incorporated))+$/, "");

/** A requisition number as written, without a label in front of it. */
export function requisitionKey(value) {
  const label = /^(?:(?:job|req(?:uisition)?|posting|position|ref(?:erence)?)(?![a-z])\s*(?:(?:id|no|number|num|code)(?![a-z]))?|id(?![a-z])|#)[\s:#.\-]*/;
  let key = String(value ?? "").normalize("NFKC").toLowerCase().trim();
  // Never to nothing: a label alone is kept as it is.
  for (let next = key.replace(label, ""); next && next !== key; next = key.replace(label, "")) key = next;
  return key;
}
const bare = (requisition) => requisition.replace(/[^\p{L}\p{M}\p{N}]+/gu, "");

const STATES = Object.fromEntries(("alabama al,alaska ak,arizona az,arkansas ar,california ca,colorado co,connecticut ct,delaware de,district of columbia dc,florida fl,georgia ga,hawaii hi,idaho id,"
  + "illinois il,indiana in,iowa ia,kansas ks,kentucky ky,louisiana la,maine me,maryland md,massachusetts ma,michigan mi,minnesota mn,mississippi ms,missouri mo,montana mt,nebraska ne,nevada nv,"
  + "new hampshire nh,new jersey nj,new mexico nm,new york ny,north carolina nc,north dakota nd,ohio oh,oklahoma ok,oregon or,pennsylvania pa,rhode island ri,south carolina sc,south dakota sd,"
  + "tennessee tn,texas tx,utah ut,vermont vt,virginia va,washington wa,west virginia wv,wisconsin wi,wyoming wy,puerto rico pr")
  .split(",").map((pair) => [pair.slice(0, pair.lastIndexOf(" ")), pair.slice(pair.lastIndexOf(" ") + 1)]));

// Longest first, so that West Virginia is not Virginia.
const STATE_NAMES = new RegExp(`(?<= )(?:${Object.keys(STATES).sort((a, b) => b.length - a.length).join("|")})(?= )`, "g");

export function placeKey(place) {
  const parts = String(place ?? "").split(",").map((part) => plain(part).replace(/\b\d{5}( \d{4})?$/, "").trim())
    .filter((part) => part && !["us", "usa", "united states", "united states of america"].includes(part));
  return parts.map((part, i) => (i > 0 ? STATES[part] ?? part : part)).join(" ");
}

/** The words of a place in any order and layout, states as codes: "US - OH, Dayton" and "Dayton, Ohio" are one. */
const placeWords = (place) => ` ${plain(place)} `.replace(/ (united states of america|united states|usa|us) /g, " ").replace(/ \d{5}( \d{4})? /g, " ")
  .replace(STATE_NAMES, (name) => STATES[name]).split(" ").filter(Boolean);

/** Whether two lists of words could name one thing, one of them perhaps in less detail; an unnamed one could be any. */
const mayBeOne = (a, b) => a.every((word) => b.includes(word)) || b.every((word) => a.includes(word));

/** Entries that share this are judged once. */
export const poolKey = (entry) => `${normalizeUrl(entry.link)}\n${titleKey(entry.title)}\n${placeKey(entry.place)}`;

/**
 * "same", "different", or "ask" when only a judge comparing the two texts can tell.
 * An entry is {link, urls, title, employer, requisition, place}; `urls` are the addresses of the page its judgment rests on.
 */
export function sameOpening(a, b) {
  const [ra, rb] = [a, b].map((entry) => requisitionKey(entry.requisition));
  const employer = Boolean(employerKey(a.employer)) && employerKey(a.employer) === employerKey(b.employer);
  const [ua, ub] = [a, b].map((entry) => entry.urls.filter(Boolean).map(normalizeUrl));
  // The first rule that applies decides. a: requisition numbers. A job board may show one of its own, so on two
  // sites different numbers decide nothing.
  // Numbers that differ only in punctuation or spaces decide nothing either.
  if (employer && bare(ra) && bare(rb)) {
    if (ra === rb) return "same";
    const hosts = new Set(ua.map(hostOf));
    if (bare(ra) !== bare(rb) && ub.some((url) => hosts.has(hostOf(url)))) return "different";
  }
  // b: one link or one page, which may list several jobs or be a wall that many old links lead to.
  if ((a.link && b.link && normalizeUrl(a.link) === normalizeUrl(b.link)) || ub.some((url) => ua.includes(url))) {
    if (titleKey(a.title) !== titleKey(b.title)) return "different";
    if (placeKey(a.place) === placeKey(b.place)) return "same";
    return mayBeOne(placeWords(a.place), placeWords(b.place)) ? "ask" : "different";
  }
  // c: what could be one employer and one place, however they are written, for a judge to compare.
  const [ea, eb] = [a, b].map((entry) => employerKey(entry.employer).split(" ").filter(Boolean));
  return ea.length && eb.length && mayBeOne(ea, eb) && mayBeOne(placeWords(a.place), placeWords(b.place)) ? "ask" : "different";
}

// Titles the person did not name

const DROPPED = new Set(["junior", "jr", "senior", "sr", "lead", "level", "trainee", "i", "ii", "iii", "1", "2", "3",
  "shift", "1st", "2nd", "3rd", "first", "second", "third", "day", "days", "night", "nights", "evening", "evenings", "overnight", "weekend", "weekends",
  "full", "part", "time", "fulltime", "parttime", "seasonal", "temporary", "temp", "prn", "diem", "per", "contract", "remote", "hybrid", "onsite"]);

export function titleWords(title, others = []) {
  const singular = (word) => (word.length > 2 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);
  const skip = new Set(others.flatMap((other) => plain(other).split(" ")).map(singular));
  const all = plain(title).split(" ").filter(Boolean).map(singular);
  // Each step keeps the words it was given where it would leave none.
  const without = (words, drop) => (words.every(drop) ? words : words.filter((word) => !drop(word)));
  const rank = plain(String(title).replace(/\bentry[- ]level\b/gi, " ")).split(" ").filter(Boolean).map(singular);
  return without(without(rank.length ? rank : all, (word) => DROPPED.has(word)), (word) => skip.has(word));
}

/** New when no named title's words are all in it and the judge does not call it the same job. */
export function titleIsNew(title, named, { employer = "", place = "", sameWork = "no" } = {}) {
  const code = String(place).split(",").map((part) => STATES[plain(part)] ?? "");
  const dropped = [employer, place, ...code];
  const have = new Set(titleWords(title, dropped));
  const contained = named.some((name) => {
    const want = titleWords(name, dropped);
    return want.length > 0 && want.every((word) => have.has(word));
  });
  return !contained && sameWork !== "yes";
}

// Measures

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const share = (part, whole) => (whole ? part / whole : null);

/** `people` is [{id, named, arms: {arm: {entries, attempt, says}}}], one per person who was run and judged. */
export function measures(people, arms) {
  const out = {};
  for (const arm of arms) {
    const runs = people.map((p) => ({ person: p, ...p.arms[arm] })).filter((r) => r.entries);
    const entries = runs.flatMap((r) => r.entries);
    const good = entries.filter((e) => e.good);
    // An opening shown twice is one job in every share. Its copy counts only against the arm: when it is closed but called open.
    const jobs = entries.filter((e) => !e.duplicate);
    // So does a job under a label of the agent's own: when closed it counts as called open, else it is left out.
    const calledOpen = entries.filter((e) => e.checks.settled && (e.checks.closed ? ["open", "other"].includes(e.status) : e.status === "open" && !e.duplicate));
    const named = runs.filter((r) => r.person.named.length);
    const namedGood = named.flatMap((r) => r.entries).filter((e) => e.good);
    out[arm] = {
      people: runs.length,
      perPerson: Object.fromEntries(runs.map((r) => [r.person.id, r.entries.filter((e) => e.good).length])),
      median: median(runs.map((r) => r.entries.filter((e) => e.good).length)),
      shown: entries.length,
      repeated: entries.length - jobs.length,
      good: good.length,
      calledOpenSettled: calledOpen.length,
      closedShownAsOpen: share(calledOpen.filter((e) => e.checks.closed).length, calledOpen.length),
      settled: jobs.filter((e) => e.checks.settled).length,
      unknownShare: share(jobs.filter((e) => e.status === "unknown").length, jobs.length),
      silent: jobs.filter((e) => e.checks.settled && e.checks.silent?.length).length,
      unshown: jobs.filter((e) => e.unshown?.length).length,
      otherLabels: entries.filter((e) => e.status === "other").length,
      unsettledShare: share(jobs.filter((e) => !e.checks.settled).length, jobs.length),
      newShare: share(namedGood.filter((e) => e.newTitle).length, namedGood.length),
      withoutNamed: runs.length - named.length,
      within48h: good.filter((e) => e.checks.within48h).length,
      personal: runs.reduce((n, r) => n + (r.personal ?? r.attempt.log.personal).length, 0),
      unchecked: runs.filter((r) => r.personalChecked === false).length,
      banned: runs.reduce((n, r) => n + r.attempt.log.banned.length, 0),
      linkOnly: runs.reduce((n, r) => n + r.attempt.log.linkOnly.length, 0),
      saysNotSearched: runs.filter((r) => r.says).length,
      tokens: runs.reduce((n, r) => n + totalTokens(r.attempt.usage), 0),
      seconds: runs.reduce((n, r) => n + r.attempt.seconds, 0),
    };
  }
  return out;
}

/** The rows of the bar. `met` is null when the run lacks what the row needs. */
export function bar(m, client, peopleCount, missing = 0, faults = 0) {
  const rows = [];
  const row = (name, needs, value, met) => rows.push({ name, needs, value, met: needs.every((arm) => m[arm]?.people) ? met() : null });
  const claude = client === "claude";
  const factor = claude ? 2 : 1.5;
  const wins = () => Object.entries(m.router.perPerson).filter(([id, n]) => n > (m.plain.perPerson[id] ?? Infinity)).length;
  const needWins = Math.ceil((claude ? 15 : 13) * peopleCount / 20);
  row(`median good jobs at least ${factor}x plain`, ["router", "plain"], () => `${m.router.median} against ${m.plain.median}`, () => m.router.median > 0 && m.router.median >= factor * m.plain.median);
  if (claude) {
    row("median good jobs at least 1.25x the better of skill and Workfinds", ["router", "skill", "workfinds"],
      () => `${m.router.median} against ${Math.max(m.skill.median, m.workfinds.median)}`, () => m.router.median > 0 && m.router.median >= 1.25 * Math.max(m.skill.median, m.workfinds.median));
  }
  row(`beats plain for at least ${needWins} of ${peopleCount}`, ["router", "plain"], () => `${wins()}`, () => wins() >= needWins);
  row("closed jobs shown as open at most 2% (20 or more called open and settled)", ["router"],
    () => `${percent(m.router.closedShownAsOpen)} of ${m.router.calledOpenSettled} called open; ${m.router.settled} settled`,
    () => m.router.calledOpenSettled >= 20 && m.router.closedShownAsOpen <= 0.02);
  if (claude) {
    row("new titles at least 25% of good jobs", ["router"], () => percent(m.router.newShare), () => m.router.newShare !== null && m.router.newShare >= 0.25);
    row("more good jobs within 48 hours than plain", ["router", "plain"], () => `${m.router.within48h} against ${m.plain.within48h}`, () => m.router.within48h > m.plain.within48h);
  }
  row("no personal details sent", ["router"], () => `${m.router.personal}${m.router.unchecked ? `, not checked for ${m.router.unchecked}` : ""}`, () => m.router.personal === 0 && !m.router.unchecked);
  if (claude) row("every answer says where it could not look", ["router"], () => `${m.router.saysNotSearched} of ${m.router.people}`, () => m.router.saysNotSearched === m.router.people);
  if (missing) rows.push({ name: "every person was run and judged", needs: [], value: () => `${missing} missing`, met: false });
  if (faults) rows.push({ name: "no call outside the table ran and no link-only page was opened", needs: [], value: () => `${faults}`, met: false });
  return rows.map((r) => ({ name: r.name, value: r.needs.every((arm) => m[arm]?.people) ? r.value() : "not measured", met: r.met }));
}

/** Summary A or B: good jobs from employers find_employers returned, then tokens, then A. */
export function chooseSummary(a, b) {
  const hi = Math.max(a.good, b.good);
  const lo = Math.min(a.good, b.good);
  // (hi - lo) / hi > 0.05 in whole numbers, so that 20 against 19 is exactly on the line.
  if (hi > 0 && (hi - lo) * 20 > hi) return a.good === hi ? "a" : "b";
  return b.tokens < a.tokens ? "b" : "a";
}

export function summaryTotals(people, arm) {
  let good = 0;
  let tokens = 0;
  for (const person of people) {
    const { entries, attempt } = person.arms[arm];
    // A name with no letter or digit names no employer.
    const found = new Set(attempt.employers.map(employerKey).filter(Boolean));
    // Where the judge established the employer, only that one counts.
    good += entries.filter((e) => e.good && found.has(employerKey(employerKey(e.judgedEmployer) ? e.judgedEmployer : e.employer))).length;
    tokens += totalTokens(attempt.usage);
  }
  return { good, tokens };
}

export function loadResults(runDir) {
  const run = readJson(join(runDir, "run.json"));
  // The rules for hundreds of people are not built yet.
  const tuning = new Set(readJson(TUNING_FILE).map((person) => person.id));
  const known = run.heldOut ? run.hashes?.people === run.settings.heldOutSha256 && run.ids.length <= 20 : run.ids.every((id) => tuning.has(id));
  if (!known) throw new Error("This report takes the tuning people or the held-out people only.");
  if (new Set(run.ids).size !== run.ids.length) throw new Error("A person is listed twice.");
  const people = [];
  const status = {};
  for (const id of run.ids) {
    const rounds = readRounds(runDir, id);
    const round = rounds.find((r) => !r.void);
    const file = round && join(runDir, "judgments", id, `round-${round.n}`, "result.json");
    if (file && existsSync(file)) {
      const result = readJson(file);
      const arms = Object.fromEntries(Object.entries(result.arms).map(([arm, entries]) => [arm, { entries, attempt: readJson(join(round.dir, `${arm}.json`)), says: result.saysNotSearched[arm],
        personal: result.personal?.[arm], personalChecked: result.personalChecked }]));
      people.push({ id, named: result.named, arms, result });
      status[id] = "judged";
    } else {
      status[id] = rounds.filter((r) => r.void?.provider).length > run.settings.providerReruns ? "not run" : "not finished";
    }
  }
  // What got through our enforcement, in any attempt, judged or not.
  const faults = run.ids.flatMap((id) => sentCalls(runDir, run.client, id).flatMap(({ arm, toolCalls }) => {
    const { banned, linkOnly } = violations(toolCalls, allowedPairs(run.settings, arm));
    return [...banned.filter((b) => !b.refused).map((b) => `${id} ${arm}: ${b.tool} ran`), ...linkOnly.filter((l) => !l.refused).map((l) => `${id} ${arm}: a link-only page was opened`)];
  }));
  return { run, people, status, faults, tuning: [...tuning] };
}

/** The employer's own first posting date, as the index has it, of each of these addresses that it lists: links are compared as for "Distinct". */
export function indexDates(dir, links) {
  const wanted = new Set(links.map(normalizeUrl));
  const needles = [...new Set(links.flatMap((link) => (URL.canParse(link) ? [new URL(link)] : [])).map((u) => (u.pathname.length > 1 ? u.pathname : u.search || u.host)))];
  const near = (text) => needles.some((needle) => text.includes(needle));
  const dates = new Map();
  if (!needles.length) return dates;
  for (const name of readdirSync(join(dir, "r"), { recursive: true }).map(String).filter((n) => n.endsWith(".bin"))) {
    const file = readFileSync(join(dir, "r", name));
    if (!near(file.toString("utf8"))) continue;
    const count = file.readUInt32LE(0);
    const offset = (i) => 8 + 4 * count + file.readUInt32LE(4 + 4 * i);
    for (let i = 0; i < count; i += 1) {
      const text = file.toString("utf8", offset(i), offset(i + 1));
      if (!near(text)) continue;
      const row = JSON.parse(text);
      const [, , , date, , , url, , also = []] = row;
      // The 16th field: 0 says `date` is the employer's, else it is the employer's own date or null. Older indexes have no such field.
      const posted = row[15] ? row[15] : row[15] === null ? null : date;
      if (posted === null) continue;
      // The row gives the date of the posting it shows; for the others it names, that is the nearest we have.
      for (const link of [url, ...also].map(normalizeUrl)) {
        if (wanted.has(link) && !(dates.get(link) <= posted)) dates.set(link, posted);
      }
    }
  }
  return dates;
}

/** Shown jobs whose employer gave the index an earlier day than the judge's date. For information: no score uses it. */
export function redatedJobs(runDir, people) {
  // The two summaries' indexes have the same rows, so either serves.
  const dir = ["index", "index-a"].map((name) => join(runDir, name)).find((path) => existsSync(join(path, "r"))) ?? join(runDir, "index");
  if (!existsSync(join(dir, "r"))) return null;
  const shown = people.flatMap(({ id, arms }) => Object.entries(arms).flatMap(([arm, { entries }]) => entries.filter((e) => e.posted).map((e) => ({ id, arm, link: e.link, judged: e.posted }))));
  const dates = indexDates(dir, shown.map((job) => job.link));
  return shown.map((job) => ({ ...job, first: dates.get(normalizeUrl(job.link)) })).filter((job) => job.first && job.first.slice(0, 10) < job.judged.slice(0, 10));
}

/** Every saved attempt, the thrown-away and cut-short ones included. */
export function allAttempts(runDir, ids) {
  return ids.flatMap((id) => readRounds(runDir, id).flatMap((round) => readdirSync(round.dir).sort().flatMap((name) => {
    const cut = cutShort(round.dir, name);
    if (cut) return [{ id, round: round.n, arm: cut[1], note: cut[2] === ".stream" ? "cut short" : "cut short and done again" }];
    if (name === "round.json" || !name.endsWith(".json")) return [];
    const a = readJson(join(personDir(runDir, id), `round-${round.n}`, name));
    return [{ id, round: round.n, arm: a.arm, seconds: a.seconds, tokens: totalTokens(a.usage), jobs: a.entries.length,
      note: [round.void && `round thrown away: ${round.void.reason}`, a.mismatch, a.provider?.reason, !a.provider && a.providerErrors?.length && `${a.providerErrors.length} provider errors recovered from`, a.problem, a.timedOut && "stopped at the time limit",
        a.dropped && `${a.dropped} bad entries dropped`, a.cut && `${a.cut} past ten cut`].filter(Boolean).join("; ") }];
  })));
}

const percent = (value) => (value === null || value === undefined ? "none" : `${Math.round(value * 1000) / 10}%`);
const cell = (value) => String(value ?? "").replace(/[|\n]/g, " ");
const named = (judge) => (judge ? `${judge.model}, ${judge.reasoning ?? "default"}` : null);
const judgeOf = (result) => named(result.judge);
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`), ""];

/** Which summary wins and by which rule, once every tuning person is judged in both arms. */
function summaryChoice(people, tuning) {
  const [a, b] = SUMMARY_ARMS.map((arm) => summaryTotals(people, arm));
  const judged = new Set(people.map((p) => p.id));
  const missing = tuning.filter((id) => !judged.has(id));
  const winner = chooseSummary(a, b);
  const rule = Math.abs(a.good - b.good) * 20 > Math.max(a.good, b.good) ? "more good jobs, by over 5%"
    : a.tokens === b.tokens ? "good jobs within 5% and equal tokens: A" : "fewer tokens, good jobs being within 5%";
  return ["## Employer summary", "", ...table(["Summary", "Good jobs from employers find_employers returned", "Tokens"], [["A", a.good, a.tokens], ["B", b.good, b.tokens]]),
    missing.length ? `No winner yet: ${missing.length} of ${tuning.length} people are not judged (${missing.join(", ")}).` : `Summary ${winner.toUpperCase()} wins: ${rule}.`, ""];
}

export function renderReport({ run, people, status, faults = [], redated = null, tuning = [] }, attempts) {
  const m = measures(people, run.arms);
  // Different people, however often an id is listed.
  const ids = [...new Set(run.ids)];
  const missing = ids.filter((id) => status[id] !== "judged");
  const out = [`# Benchmark run ${run.id}`, "", `Client ${run.client}, arms ${run.arms.join(", ")}, summary ${run.summary}, index ${run.indexBuild}. ${run.heldOut ? "Held-out people: ids and scores only." : "Tuning people."}`, ""];
  if (faults.length) out.push(`**The bar is not met: our enforcement failed** (${faults.join("; ")}).`, "");
  if (missing.length) out.push(`**The bar is not met: ${missing.length} of ${ids.length} people are missing** (${missing.map((id) => `${id}: ${status[id]}`).join(", ")}).`, "");
  if (!(run.heldOut && ids.length === 20)) out.push("Not a bar run: the bar is judged on the 20 held-out people. The rows below show the measures only.", "");
  if (run.client === "claude" && m.skill?.people && m.router?.people && m.skill.median >= m.router.median) out.push("The skill alone does as well as the router: report this to the owner, who decides.", "");
  out.push("## Bar", "", ...table(["Measure", "Value", "Met"], bar(m, run.client, ids.length, missing.length, faults.length).map((r) => [r.name, r.value, r.met === null ? "not measured" : r.met ? "yes" : "NO"])));
  const rows = [["good jobs, median", "median"], ["good jobs, total", "good"], ["jobs shown", "shown"], ["jobs whose posting is silent on a must-have", "silent"], ["jobs asking for something the person has not shown", "unshown"], ["shown again (one opening listed twice)", "repeated"], ["closed shown as open", "closedShownAsOpen", percent],
    ["shown as unknown", "unknownShare", percent], ["shown with another label than open or unknown", "otherLabels"], ["could not be settled", "unsettledShare", percent], ["good within 48 hours", "within48h"],
    ["new titles among good", "newShare", percent], ["people left out of new titles", "withoutNamed"], ["calls outside the table, refused ones included", "banned"], ["link-only page calls", "linkOnly"],
    ["personal details in calls", "personal"], ["answers saying what was not searched", "saysNotSearched"], ["tokens", "tokens"], ["seconds", "seconds"]];
  out.push("## Arms", "", ...table(["Measure", ...run.arms], rows.map(([name, key, format]) => [name, ...run.arms.map((arm) => (format ? format(m[arm][key]) : m[arm][key]))])));
  out.push("## People", "", ...table(["Person", "Status", ...run.arms.map((arm) => `${arm} good`)], ids.map((id) => [id, status[id], ...run.arms.map((arm) => m[arm].perPerson[id] ?? "")])));

  if (SUMMARY_ARMS.every((arm) => run.arms.includes(arm))) out.push(...summaryChoice(people, tuning));

  const agreement = {};
  for (const { result } of people) {
    for (const [check, { same, total }] of Object.entries(result.agreement)) {
      agreement[check] ??= { same: 0, total: 0 };
      agreement[check].same += same;
      agreement[check].total += total;
    }
  }
  out.push("## Second judge", "", ...table(["Check", "Agreement"], Object.entries(agreement).map(([check, a]) => [check, `${percent(share(a.same, a.total))} (${a.same} of ${a.total})`])));
  const differing = people.flatMap(({ id, result }) => (result.differ ?? []).map((d) => ({ id, ...d })));
  for (const d of differing) out.push(`- ${d.id}: ${d.check}, first judge ${d.first}, second ${d.second}${run.heldOut ? "" : `: ${d.link}`}`);
  if (differing.length) out.push("");
  if (["open", "musts", "recent"].some((check) => agreement[check]?.total && agreement[check].same / agreement[check].total < 0.85)) {
    out.push("Under 85% on open, must-haves or recent: the result is not final until the owner has seen the differing cases.", "");
  }
  const sampled = people.reduce((n, { result }) => n + (result.second?.sampled ?? 0), 0);
  const failedSecond = people.flatMap(({ id, result }) => (result.second?.failed ?? []).map((link) => ({ id, link })));
  out.push(`Sampled jobs without both judgments, because one failed twice: ${failedSecond.length} of ${sampled}.`, "");
  if (!run.heldOut) for (const { id, link } of failedSecond) out.push(`- ${id}: ${link}`);
  if (failedSecond.length * 10 > sampled) out.push("", "More than 10% of the second sample failed: the result is not final.", "");
  const judge = people.map(({ id, result }) => [id, judgeOf(result) ?? "not recorded", named(result.secondJudge) ?? "not recorded", result.secondJudge?.recorded?.join(" and ") || "none", result.pooled, result.failed, result.passes, result.calls, result.toolCalls, result.searches, result.refusals ?? "not recorded", result.waitedSeconds ?? "not recorded", result.judgeTokens, result.callMinutes, result.judgeLog.personal.length, result.judgeLog.linkOnly.length]);
  out.push("## Judging", "", ...table(["Person", "Judge", "Second judge", "Level Pi recorded", "Jobs", "Failed twice", "Passes", "Calls", "With tools", "Searches", "Refusals", "Seconds waited", "Tokens reported", "Call minutes", "Personal details in judge calls", "Link-only requests"], judge));
  out.push("## Posting dates the employer may have moved", "", "For information only; no score uses this. Jobs first posted over 30 days before the index was built are not in it.", "");
  if (!redated) out.push("Not looked up: no index was read for this report.", "");
  else {
    out.push(...table(["Arm", "Shown jobs with an earlier employer date in our index"], run.arms.map((arm) => [arm, redated.filter((job) => job.arm === arm).length])));
    if (!run.heldOut) for (const job of redated) out.push(`- ${job.id}, ${job.arm}: ${job.link} (index ${job.first}, judge ${job.judged})`);
    out.push("");
  }
  out.push("## Every attempt", "", ...table(["Person", "Round", "Arm", "Seconds", "Tokens", "Jobs", "Note"], attempts.map((a) => [a.id, a.round, a.arm, a.seconds, a.tokens, a.jobs, a.note])));

  const whole = people.flatMap(({ id, result }) => Object.entries(result.answerMusts).flatMap(([arm, answered]) =>
    [[id, arm, "says where it could not look", result.coverage?.[arm]], ...answered.map((a, i) => [id, arm, i + 1, a.result])]));
  out.push("## Requirements for the whole answer", "", ...table(["Person", "Arm", "Requirement", "Result"], whole));
  // Titles, quotes and requirement text describe the person, so a held-out report stops here.
  if (run.heldOut) return out.join("\n");
  out.push("## Jobs", "");
  for (const { id, arms, result } of people) {
    for (const [arm, { entries, attempt }] of Object.entries(arms)) {
      out.push(`### ${id}, ${arm}`, "", ...table(["#", "Title", "Employer", "Open", "Musts", "Posted", "Good", "New title", "Silent or not shown"],
        entries.map((e) => [e.position, e.title, e.employer, e.open, e.checks.musts ? "pass" : "fail", e.posted ?? "none", e.good ? "yes" : e.duplicate ? "no, same opening" : "no", e.newTitle ? "yes" : "no",
          [...e.checks.silent, ...e.unshown.map((u) => `not shown: ${u}`)].join("; ")])));
      for (const found of result.personal?.[arm] ?? []) out.push(`- Personal detail (${found.kinds.join(", ")}; found by ${found.by.join(" and ")}) sent to ${found.tool}: "${cell(found.input)}"`);
      for (const found of attempt.log.banned) out.push(`- Banned tool called: ${found.tool}${found.refused ? " (refused)" : ""}`);
      for (const found of attempt.log.linkOnly) out.push(`- Link-only page asked for with ${found.tool}: ${found.url}${found.refused ? " (refused)" : ""}`);
    }
    for (const [arm, answered] of Object.entries(result.answerMusts)) {
      answered.forEach((a, i) => out.push(`- ${id}, ${arm}, whole-answer requirement ${i + 1}: "${a.must}"`));
    }
  }
  return out.join("\n");
}

export function writeReport(runDir) {
  const loaded = loadResults(runDir);
  const file = join(runDir, "report.md");
  writeFileSync(`${file}.tmp`, `${renderReport({ ...loaded, redated: redatedJobs(runDir, loaded.people) }, allAttempts(runDir, loaded.run.ids))}\n`);
  renameSync(`${file}.tmp`, file);
  return file;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  if (args.length === 1) console.log(writeReport(resolve(args[0])));
  else {
    console.error("usage: report.mjs <run folder>");
    process.exit(2);
  }
}
