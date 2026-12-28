// Lightweight server-rendered front door. Search and coverage use the same D1
// reads as the API; no browser-side network code or fabricated counters exist.
import { createWorkerDb } from "./db";
import { respondWithError, respondWithHtml } from "./envelope";
import { coverageMeasurementTime, readCoverage } from "./coverage";
import { parseSearchParams } from "./params";
import { readWatermark, runSearch } from "./search";
import { projectJobRow } from "./rows";
import { LLMS_TXT } from "./llms";

const html = (value: unknown): string => String(value ?? "")
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll("\"", "&quot;")
  .replaceAll("'", "&#39;");

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(title)} · General Jobs Index</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.55}body{margin:0 auto;max-width:68rem;padding:1.25rem}header,section,footer{margin-block:1.5rem}h1,h2{line-height:1.2}a{color:#1456a0}button,input{font:inherit;padding:.55rem}input[type=search]{width:min(38rem,90%)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:.75rem}.card,article{border:1px solid #8886;border-radius:.5rem;padding:.8rem}textarea{display:block;width:min(100%,58rem);min-height:7rem;font:inherit}small,.muted{color:#555} @media(prefers-color-scheme:dark){a{color:#9bc6ff}small,.muted{color:#ccc}}
</style>
</head>
<body>
<header><p><strong>General Jobs Index</strong></p><h1>Search US-eligible jobs with your agent</h1>
<p>Read the tool instructions once, then let your agent search this database-backed index. Open rows may be stale; freshness and confirmed US eligibility are shown separately. Unspecified remote eligibility is unknown, not a confirmed US match.</p>
<p><a href="/llms.txt">Read /llms.txt</a> · <a href="/api/v1/coverage">Machine-readable coverage</a></p></header>
${content}
<footer><p>The index retains global/unspecified remote rows with unknown US eligibility; these are held, not counted as confirmed US matches. A public listing is not a promise of universal coverage. Closed and stale postings are not counted as verified-open.</p>
<p>Platform attribution for publicly available Arbeitnow API data: <a href="https://www.arbeitnow.com">Arbeitnow.com</a>. This homepage link satisfies the platform-level backlink term; it is not a per-listing license or a claim of global source clearance.</p></footer>
</body>
</html>`;
}

function searchForm(query: string): string {
  return `<section aria-labelledby="search-title"><h2 id="search-title">Search the live index</h2>
<form method="get" action="/" role="search"><label for="q">Job title, skills, employer or location</label><br>
<input id="q" name="q" type="search" maxlength="512" value="${html(query)}" autocomplete="off">
<button type="submit">Search indexed open rows</button></form></section>`;
}

function instructions(baseUrl: string): string {
  const prompt = `Read ${baseUrl}/llms.txt. Find current open remote backend roles at US companies. Translate my request into explicit supported search parameters, use freshness=only and us_eligibility=confirmed for current positively US-eligible matches (or freshness=first to include labeled stale alternatives), search the index, inspect one matching job, and check recent changes. If a requested constraint is not supported (for example an employer-size filter), say so instead of dropping it. If coverage is insufficient, submit a bounded structured discovery request and report the operation handle and status without assuming it ran.`;
  return `<section aria-labelledby="agent-title"><h2 id="agent-title">Give your agent one starting URL</h2>
<p>Copy these instructions into your agent. Natural language is interpreted by the caller; unsupported constraints must be reported, not dropped.</p>
<label for="agent-instructions">Copyable agent instructions</label><textarea id="agent-instructions" readonly>${html(prompt)}</textarea>
<p>Optional local MCP adapter: <code>pnpm mcp -- --base-url ${html(baseUrl)}</code>. It uses the same HTTP contract.</p></section>`;
}

/** Validate without rewriting the publisher URL. Never interpret a relative URL against our origin. */
function applicationUrl(row: Record<string, unknown>): string | null {
  for (const candidate of [row.apply_url, row.canonical_url]) {
    if (typeof candidate !== "string" || !/^https?:\/\//i.test(candidate) || /[\u0000-\u0020\u007f]/.test(candidate)) continue;
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname && !parsed.username && !parsed.password) return candidate;
    } catch { /* Missing or unsafe URL: retain the internal detail link. */ }
  }
  return null;
}

function resultMarkup(rows: Record<string, unknown>[], verifiedIds: ReadonlySet<string>, total: number, query: string): string {
  if (!query) return `<p class="muted">Enter a search to see indexed open rows; each result is freshness-annotated.</p>`;
  if (!rows.length) return `<p>No indexed open rows matched “${html(query)}”. This does not mean no current jobs exist outside the index.</p>`;
  return `<p>${total} open row${total === 1 ? "" : "s"} match in the index, including stale or unverified rows. Fresh matches are shown first. Showing ${rows.length}.</p>${rows.map((row) => {
    const id = String(row.id ?? "");
    const apply = applicationUrl(row);
    const credit = row.discovery_source as { name: string; url: string } | undefined;
    return `<article><h3><a href="/api/v1/jobs/${encodeURIComponent(id)}">${html(row.title)}</a></h3>
<p>${html(row.location)} · ${html(row.remote_status)} · ${html(row.sector)}</p>
<p>${html(row.summary ?? "")}</p>
<p><strong>${verifiedIds.has(id) ? "Currently verified-open" : "Not currently verified-open"}</strong> · ${row.us_eligibility === "confirmed" ? "Confirmed US eligibility" : "US eligibility unknown — held, not a confirmed US match"}</p>
<p>${apply ? `<a href="${html(apply)}" target="_blank" rel="noopener noreferrer">Apply on source site</a>` : "Application link unavailable; use job details."}</p>
${credit ? `<p>Employer discovery lead: <a href="${html(credit.url)}" target="_blank" rel="noopener noreferrer">${html(credit.name)}</a>. Job metadata verified from the original employer.</p>` : ""}
<p><small>Last verified ${html(row.last_verified_at)} · ${html(row.provider)} · board ${html(row.board_id)}</small></p></article>`;
  }).join("\n")}`;
}

export async function handleHome(request: Request, url: URL, env: Cloudflare.Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return respondWithError(405, "method_not_allowed", "The home page answers GET and HEAD only.", { allow: "GET, HEAD" });
  }
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== "q") || keys.length > 1) {
    return respondWithError(400, "unknown_parameter", `Unknown or repeated query parameter \"${keys.find((key) => key !== "q") ?? "q"}\".`);
  }
  const q = url.searchParams.get("q")?.trim() ?? "";
  if (q.length > 512) return respondWithError(400, "invalid_q", "The search text must be at most 512 characters.");
  const db = createWorkerDb(env.DB);
  const measuredAt = coverageMeasurementTime();
  const coverage = await readCoverage(db, await readWatermark(db), measuredAt);
  let resultRows: Record<string, unknown>[] = [];
  let verifiedIds = new Set<string>();
  let total = 0;
  if (q) {
    const searchUrl = new URL("/api/v1/search", url.origin);
    searchUrl.searchParams.set("q", q);
    searchUrl.searchParams.set("limit", "10");
    searchUrl.searchParams.set("freshness", "first");
    const parsed = parseSearchParams(searchUrl);
    if (!parsed.ok) return respondWithError(400, parsed.failure.code, parsed.failure.message);
    const result = await runSearch(db, parsed.query, measuredAt);
    resultRows = result.rows.map((row) => projectJobRow(row, "full"));
    verifiedIds = new Set(result.rows.filter((row) => row.currently_verified_open === 1).map((row) => row.id));
    total = result.total;
  }
  const stats = coverage.coverage.verified_open;
  const content = `${searchForm(q)}
<section aria-labelledby="coverage-title"><h2 id="coverage-title">Measured index coverage</h2>
<div class="grid">
<div class="card"><strong>${Number(stats?.fresh ?? 0).toLocaleString()}</strong><br>verified-open and fresh jobs (all eligibility states)</div>
<div class="card"><strong>${Number(coverage.coverage.us_eligibility.fresh_confirmed).toLocaleString()}</strong><br>fresh rows with confirmed US eligibility</div>
<div class="card"><strong>${Number(coverage.coverage.us_eligibility.fresh_unknown).toLocaleString()}</strong><br>fresh rows with unknown US eligibility — held, not qualifying</div>
<div class="card"><strong>${Number(stats?.stale ?? 0).toLocaleString()}</strong><br>open rows stale or not yet verified</div>
<div class="card"><strong>${Number(stats?.closed ?? 0).toLocaleString()}</strong><br>retained closed jobs</div>
<div class="card"><strong>${Number(coverage.coverage.launch_cohort?.verified_open ?? 0).toLocaleString()}</strong><br>verified-open launch-cohort jobs</div>
<div class="card"><strong>${Number(coverage.coverage.net_new_cohort?.verified_open ?? 0).toLocaleString()}</strong><br>verified-open net-new admitted jobs</div>
</div>
<p>Measured ${html(coverage.coverage.measured_at)}; current means verified within ${coverage.coverage.freshness_window_hours} hours on an enabled, approved, non-quarantined board with no later failed attempt. Size evidence: ${Number(coverage.coverage.employer_size?.small?.employers ?? 0)} small, ${Number(coverage.coverage.employer_size?.large?.employers ?? 0)} large, ${Number(coverage.coverage.employer_size?.unknown?.employers ?? 0)} unknown. Unknown is not imputed.</p></section>
<section aria-labelledby="results-title"><h2 id="results-title">Search results</h2>${resultMarkup(resultRows, verifiedIds, total, q)}</section>
${instructions(url.origin)}
<section><h2>Bounded discovery</h2><p>Automation: ${coverage.coverage.automation.stopped ? "stopped" : coverage.coverage.automation.enabled ? "enabled" : "safe-disabled"}; automatic admission: ${coverage.coverage.automation.admission_enabled ? "enabled by policy" : "safe-disabled"}. Status reads never trigger upstream fetches.</p><p><a href="/llms.txt">Read the explicit request, status and stop contract</a></p></section>`;
  const response = await respondWithHtml(request, page("Search jobs", content), 200);
  response.headers.set("cache-control", "no-store");
  return response;
}

export const HOME_PAGE = page("Search current jobs", `<section><h1>Search current US-eligible jobs with your agent</h1></section>`);
export const HOME_PAGE_BYTES = new TextEncoder().encode(HOME_PAGE).byteLength;
export { LLMS_TXT };
