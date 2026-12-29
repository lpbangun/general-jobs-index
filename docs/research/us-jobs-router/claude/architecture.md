# Architecture and cost (question E), with a challenge to the premise

All web sources accessed 2026-12-29. **[F]** fact from a source, repo file or my test; **[E]** estimate; **[G]** guess. Source keys are at the end.

## 1. Five most decision-relevant findings

1. **The current design cannot meet its own 2-hour freshness rule on free D1, even at today's size.** Re-verifying an unchanged job writes at least 10 rows. 2,342 jobs × 12 cycles × 10 = 281,040 rows a day, against a limit of 100,000 [E; limit F, C2].
2. **"The user's side fetches live postings" is unsafe as a general rule.** In the chat apps the vendor's servers fetch, not the user's machine. Anthropic's API docs say its web fetch tool will not open a URL that came only from the MCP connector [F, A3]. The Worker should therefore do the live fetch wherever the provider allows it, which means dropping the "no query-time fetch" rule.
3. **A board directory alone does not route.** It says where Acme's jobs are, not which of 5,000 boards has a Tampa nursing job. It needs a small content summary per board (a "sketch").
4. **SmartRecruiters needs a decision now.** `api.smartrecruiters.com/robots.txt` disallows everything for general bots [F, T1]. The manifest reviewed `jobs.smartrecruiters.com/robots.txt`, but the adapter calls the API host. That provider supplies 1,016 of 2,342 rows (43%) and 1,033 of 1,068 requests per cycle (97%) [F, R1].
5. **Directories rot faster than the frame assumes.** Of 13 approved boards I re-queried after about 96 days, 3 were empty or gone: `arrivelogistics` (37 jobs before), `insomniacookies` (250) and `coursera` (9) [F, T1]. The sample is small and not random.

## 2. Evidence

### Free limits that matter

| Resource | Free limit | Source |
|---|---|---|
| Worker requests | 100,000/day | C1 |
| Worker CPU | 10 ms per request or cron run; waiting on the network is separate | C1 |
| External fetches | 50 per invocation, 6 waiting at once | C1 |
| D1 reads / writes | 5M / 100,000 rows per day; queries fail once exceeded | C2 |
| D1 storage | 500 MB per database, 10 databases, 5 GB total | C2, C3 |
| Static assets | Requests free and unlimited; 20,000 files, 25 MiB each | C1, C4 |
| Durable Objects | 100,000 requests/day | C5 |

### What today's code costs

**Storage.** The database grew from 1,634,304 to 35,590,144 bytes while opening 2,250 jobs [F, `reports/cycle-1`]. That is 15.1 KB per job, so one 500 MB database holds about 33,000 jobs and 5 GB about 331,000 [E].

**Writes.** For an unchanged job, `canonical-refresh-store.ts` does the following [E, from the SQL and index definitions; D1's own counter was not checked]:

- `jobs` update: 1 row + 3 indexes containing `status` = 4
- `job_observations` upsert: 1 row + 3 indexes = 4
- `canonical_snapshot_members` insert: 1 row + primary-key index = 2
- Full-text trigger: deletes and reinserts the text even when nothing changed. Not counted, so 10 is a floor.

At 10 rows, 100,000 writes cover 10,000 verifications a day: 10,000 jobs daily, or 833 jobs every 2 hours.

**Reads.** I ran `EXPLAIN QUERY PLAN` on the real schema. The open count, result page and `MAX(last_verified_at)` watermark each scan the table; the facet check scans it four times.

| Query | Rows read at 2,342 jobs | Searches/day in 5M |
|---|---|---|
| No keyword, no facet (3 scans) | 7,026 | 711 |
| No keyword, one facet (7 scans) | 16,394 | 305 |
| Same faceted query at 100,000 jobs | 700,000 | 7 |

Reads run out long before the 100,000 requests do.

### Four architectures

US openings were 7.7M in October 2026 [F, B1]; percentages below use that figure.

| | A. Fixed hosted index | B. Skill only | C. Static snapshot | D. Sketch-routed live fetch |
|---|---|---|---|---|
| Hosted | One slim row per job, written only on change | Nothing, or a text file of boards | Compact job shards built in CI, served as assets | Board directory, sketches, short-lived board cache |
| Live fetch | None | Host's web tool | None | Worker |
| Thrown away | Observations, snapshots, 2-hour rule | Almost everything | D1 | Per-job rows as source of truth, discovery pilot |
| Binding limit | D1 writes | Host behaviour, no control | CI polling, freshness, rights | CPU, provider politeness |
| Ceiling | ~375,000 jobs, 4.9% [E] | Whatever web search indexes | Not limited by D1 | Boards in the directory |
| Freshness | Hours to a day | Unknown, may be cached | Build interval | Minutes |
| Main risk | Rehosting rights, refresh cost | Stale or invented results | Same rights problem as A | Wrong boards picked |

**A.** Assume a 30-day posting life [G] and 4 writes per open or close [G]. Each job costs 2 × 4 / 30 = 0.27 writes a day; 100,000 / 0.27 ≈ 375,000 jobs. Storage is not the obstacle: a slim schema measured 230 bytes per job [F, T2, synthetic repeats of one board], or 1.8 GB for all 7.7M.

**B.** The null hypothesis: it costs nothing. If D cannot beat it, do not build D.

**C.** Standard GitHub runners are free for public repositories [F, G1], so CI can build snapshots. D borrows this for sketches.

**D at scale** [E]. Assume a session of 3 searches × 6 boards, plus 3 other calls and 3 handshake messages:

| Resource | Per session | Sessions/day |
|---|---|---|
| Worker requests | 9 | 11,111 |
| D1 cache writes, every board missed, 1 row per board | 18 | 5,555 |
| Durable Object rate-limit calls | 18 | 5,555 |

- **Politeness is the tighter limit.** Lever's robots file asks for a 1-second crawl delay [F, T1]. At 1 request/second, 10 simultaneous users each needing 6 uncached Lever boards wait up to 60 seconds. A shared cache and one rate-limiter object per provider are required.
- **CPU is the main unknown.** Local Node parse-and-filter times [F, T1; not measured on Workers]:

| Payload | Size | First run / median |
|---|---|---|
| Greenhouse list, 235 jobs | 188 KB | 0.9 / 0.8 ms |
| Same board with descriptions | 3.0 MB | 7.9 / 7.0 ms |
| Ashby, 53 jobs | 778 KB | 6.9 / 1.6 ms |

  Use Greenhouse's list endpoint, not the adapter's `content=true`, and cap bytes per call.
- **Sketch refresh.** 5,000 boards at one request each is 5,000 requests, or 83 minutes if all sit on one host at 1/second. Run it in CI or on the operator machine. A stale sketch costs recall, but never shows a dead job as live.

### Who performs each live fetch

A remote MCP server cannot fetch from the user's machine. It fetches from Cloudflare.

| Host | Calls our MCP | Opens other URLs | Consequence |
|---|---|---|---|
| Claude web, desktop, mobile | Anthropic's infrastructure, all plans; Free allows one custom connector [F, A1] | Anthropic's servers. API rule: URLs seen only in MCP connector results are refused, and robots.txt applies [F, A3]. Whether the consumer app behaves the same is **unverified** | Worker fetches. Otherwise show the user a link |
| Claude Code (local) | The user's machine for a locally configured server [G] | The user's machine through shell `curl` | True client fetch is possible |
| ChatGPT web | OpenAI's servers. Custom servers: Business and Enterprise/Edu, web only [F, O1]. Others need a published plugin; install rights vary by plan [F, O2] | OpenAI's servers as `ChatGPT-User` [F, O3] | Worker fetches; plan for plugin review |
| Codex (local) | User's machine, from `config.toml` [F config, G network path] | Hosted web search, **cached by default** [F, O4]; shell commands run locally if network is allowed | Do not trust default search for freshness |
| Gemini app | Google's servers [G]. US users 18+, personal account, set up on the web [F, M1] | Google's servers [G]. The API tool tries an index cache first, then live [F, M2] | Worker fetches |

### Host, fetch or link

| Treatment | What |
|---|---|
| **Host** | Employer, provider, board ID, location, industry, robots/terms status, last check; sketches (counts by role family, state, remote and job type, plus newest posting date); search recipes; skills |
| **Worker fetches, short cache** | Greenhouse, Lever, Workable, Recruitee and Ashby where terms allow. Return title, location, posting date, URL and fetch time. `api.ashbyhq.com/robots.txt` returned 401, so its status needs review [F, T1] |
| **Host's own search** | Long-tail career sites and boards with no usable endpoint |
| **Link only** | LinkedIn, Indeed, SmartRecruiters until resolved, and anything behind a login or block |

A live fetch by the Worker is still our bot. A user's request does not remove robots or terms duties.

## 3. What breaks the premise

- **"Reach" can be made meaningless.** A LinkedIn link technically reaches millions of jobs. Measure instead the share of known-open, fitting jobs an agent surfaces and confirms live within a fixed number of calls.
- **Routing brings back some indexing.** If 2% of 5,000 boards hold a suitable job [G], six random boards yield 0.12 hits. Sketches fix this, but they need refreshing. The saving is one check per board instead of ten writes per job.
- **Permission review does not scale per board.** The recorded curation basis is 5.8 minutes per board [F, `cost-per-employer.json`]. 5,000 boards would take 483 hours. Review must move to provider level, with employer exceptions.
- **ATS bias remains.** Employers without open ATS endpoints get only search recipes, so "any industry" is not yet supportable.
- **The MCP may add little.** The skill might deliver most of the value; only a comparison with B can show this.
- **"Free for anyone" has gaps**, chiefly ChatGPT consumer access.

**What survives:** stop treating stored rows as coverage. **What changes:** "the user's side fetches" becomes "the Worker fetches where allowed; the host searches elsewhere".

## 4. Recommendation

Build **D, with B as its fallback and its benchmark**. Start with four read-only tools: `find_boards`, `search_live` (at most 6 boards), `check_job` and `search_recipes`. Every result carries `source`, `posted_at`, `fetched_at` and `live | cached | link_only`.

### Existing code

| Action | Code |
|---|---|
| **Keep** | `lib/ats-adapters.ts` parsing and board detection, `job-normalization.ts`, `public-web.ts` limits, provider pacing rules, `serve/envelope.ts`, manifest schema and receipts, offline fixtures |
| **Change** | `clients/mcp.ts`: serve Streamable HTTP from the Worker. It announces `2025-03-26`; the current spec, `2026-07-28`, is stateless and adds `server/discover` [F, S1]. Claude still accepts older versions [F, A2] |
| **Change** | Adapters: list-only fetches. Manifest: provider-level policy, and robots checks against the host actually called |
| **Change** | `serve/worker.ts` and the `VAL-INV-010` offline check: allow fetches only in one allowlisted module. This reverses a repo rule and needs the owner's approval |
| **Freeze, delete if the test passes** | `jobs`, observations, snapshots, changes feed, `ingest/`, `publish/`, `canonical-refresh-store.ts` |
| **Delete** | The pilot, scheduler, activation-envelope and emergency-journal code in `discovery/`, plus public discovery endpoints and their tables. `src/discovery/` is 11,129 lines. Keep identity, board resolution and source attribution, which `serve/` partly imports |

### Smallest test

1. **CPU check.** Run `search_live` on 6 mixed boards on a free Worker. Pass: no CPU-limit errors in 200 calls. This needs deploy approval.
2. **Value check.** Take 20 seeker briefs across industries, half of them non-office work. Compare the plain agent, agent + skill (B), and agent + skill + router (D), with the same call budget. Count fitting jobs in the top 10 that are confirmed open and posted within 14 days. Use a hand-built directory of about 200 boards.
3. **Decision rule** (proposed). Build D only if it beats B by at least 2 such jobs per brief, and by some margin on the non-office half. Otherwise ship the skill alone.

If the CPU check fails, shrink to 1–2 boards per call before considering a paid plan.

## 5. Unverified items and gaps

- Actual D1 `rows_written` per refresh, and CPU time on Workers.
- Whether the Claude and Gemini consumer apps can open URLs returned by our MCP.
- Which ChatGPT consumer plans could install a published plugin like this one.
- Where 5,000 licensed board IDs would come from, the share of US openings they hold, and the 2%, 30-day and 4-write guesses.
- Provider terms were not re-read; only robots files were checked. The SmartRecruiters finding is a robots fact, not a legal conclusion.
- Cloudflare documents working Cache API calls for custom domains [C6]. I did not confirm `workers.dev`, so D uses a D1 cache.

## Sources

**Cloudflare** (`developers.cloudflare.com`): C1 [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · C2 [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · C3 [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · C4 [Static assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) · C5 [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · C6 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)

**Hosts:** A1 [Claude custom connectors](https://claude.com/docs/connectors/custom/remote-mcp) · A2 [Building for Claude](https://claude.com/docs/connectors/building/index.md) · A3 [Claude web fetch](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool) · O1 [ChatGPT custom MCP](https://help.openai.com/en/articles/12584461-connectors-in-chatgpt) · O2 [ChatGPT plugins](https://help.openai.com/en/articles/20001256-plugins-in-chatgpt) (search excerpt only) · O3 [OpenAI bots](https://developers.openai.com/api/docs/bots) · O4 [Codex web search](https://learn.chatgpt.com/docs/web-search) · M1 [Gemini custom apps](https://support.google.com/gemini/answer/17209137?hl=en) · M2 [Gemini URL context](https://aistudio.google.com/docs/url-context)

**Other:** B1 [BLS JOLTS](https://www.bls.gov/news.release/jolts.nr0.htm) · G1 [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) · S1 [MCP changelog](https://modelcontextprotocol.io/specification/latest/changelog)

**Repo:** R1 `reports/d5/db-jobs-by-provider.json`, `reports/d5/cost-per-employer.json`, `manifest/boards.json`

**My tests:** T1, public GETs at about 1/second to the robots files and board endpoints of Greenhouse, Lever and Ashby, plus robots files only for SmartRecruiters and Workable. T2, a local SQLite file of 100,000 rows built from one Greenhouse list.
