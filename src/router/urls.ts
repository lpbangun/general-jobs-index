// The five accepted posting addresses (contract section 4) and the one request each becomes.

export type Source = "greenhouse" | "lever" | "ashby" | "workday" | "paylocity";

export interface Posting {
  source: Source;
  id: string;
  /** Host of the posting address. */
  host: string;
  requestUrl: string;
  /** The requested host: robots rules, pacing and pauses are kept per this. */
  pacingKey: string;
}

const REFUSED = { refused: "address not supported; open the link yourself" };
const NAME = /^[A-Za-z0-9_-]{1,100}$/;
const ID = /^[A-Za-z0-9-]{1,64}$/;
const WORKDAY_HOST = /^([a-z0-9-]+)\.wd[0-9]{1,3}\.myworkdayjobs\.com$/;
const LOCALE = /^[a-z]{2}-[A-Z]{2}$/;

// Matched on the raw text: `new URL` would hide ports, dot segments and backslashes.
const ADDRESS = /^https:\/\/([A-Za-z0-9.-]+)(\/[^\s?#\\\x00-\x1f\x7f]*)(\?[^\s#]*)?(#\S*)?$/;

export function parsePosting(url: string): Posting | { refused: string } {
  const match = url.length <= 2000 ? ADDRESS.exec(url) : null;
  if (!match) return REFUSED;
  const host = match[1]!.toLowerCase();
  const path = match[2]!.replace(/\/$/, "");
  const parts = path.slice(1).split("/");
  const posting = (source: Source, id: string, requestUrl: string): Posting =>
    ({ source, id, host, requestUrl, pacingKey: new URL(requestUrl).hostname });
  const [a = "", b = "", c = "", d = ""] = parts;

  if (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io") {
    if (parts.length !== 3 || b !== "jobs" || !NAME.test(a) || !ID.test(c)) return REFUSED;
    return posting("greenhouse", c, `https://boards-api.greenhouse.io/v1/boards/${a}/jobs/${c}`);
  }
  if (host === "jobs.lever.co") {
    if (parts.length !== 2 || !NAME.test(a) || !ID.test(b)) return REFUSED;
    return posting("lever", b, `https://api.lever.co/v0/postings/${a}/${b}`);
  }
  if (host === "jobs.ashbyhq.com") {
    if (parts.length !== 2 || !NAME.test(a) || !ID.test(b)) return REFUSED;
    return posting("ashby", b, `https://${host}/${a}/${b}`);
  }
  if (host === "recruiting.paylocity.com") {
    if (parts.length !== 4 || a !== "Recruiting" || b !== "Jobs" || c !== "Details" || !ID.test(d)) return REFUSED;
    return posting("paylocity", d, `https://${host}/Recruiting/Jobs/Details/${d}`);
  }
  const tenant = WORKDAY_HOST.exec(host)?.[1];
  if (tenant === undefined || match[3] !== undefined) return REFUSED;
  const skip = LOCALE.test(a) && c === "job" ? 1 : 0;
  const site = parts[skip]!;
  const rest = parts.slice(skip + 2);
  if (parts[skip + 1] !== "job" || !NAME.test(site) || rest.length === 0) return REFUSED;
  // `/apply` is the application form: its lookup answers 404 for a live job.
  if (rest.some((part) => part === "" || part === "." || /\.\.|%2e|%2f|%5c/i.test(part)) || rest.at(-1) === "apply") return REFUSED;
  return posting("workday", rest.join("/"), new URL(`https://${host}/wday/cxs/${tenant}/${site}/job/${rest.join("/")}`).href);
}
