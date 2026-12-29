# Agents and search (questions C and D)

All sources accessed 2026-12-29. Labels: **F** = fact from a cited source, **T** = my own test that day, **I** = inference, **U** = unverified. Search tests used my agent's built-in US web search, which is not Google and returns model-written summaries. Samples are small.

## 1. Five most decision-relevant findings

1. **Search-engine discovery of ATS postings was mostly dead links (T).** Of 29 Greenhouse, Lever and Ashby posting URLs returned by four queries or their result sets, 4 were still on the public board API and 25 were not (86%). Only 2 of 29 were published in the previous 14 days. Recipes can discover employers; they cannot establish openness or recency.
2. **Free, open job MCPs already cover much of the "router" (T).** Workfinds (no auth, 7-day filter) returned 17 Columbus, OH registered-nurse jobs posted 12-23 to 12-27, and 115 US "customer success manager" jobs from 7 days. Find My Remote is also open. Claude has official Indeed and ZipRecruiter connectors; ChatGPT has their apps.
3. **ChatGPT is the narrow gate.** OpenAI's help says custom MCP is for Business/Enterprise/Edu on web only, so ordinary users need a published plugin. The plugin guidelines say OpenAI "cannot approve plugins that primarily function as unofficial connectors to third-party services, including pass-through intermediary software layers" and prohibit unauthorized scraping (F). A router over other people's boards risks rejection (I).
4. **The skill is portable; its scripts are not (F).** `SKILL.md` folders work in Claude, Codex, Gemini and Antigravity. Gemini does not support skill scripts that need the internet, and ChatGPT's help limits skills to business/education plans. Ship instructions and references only.
5. **Title search is what the tools offer; expansion must happen in the user's agent (T).** Workfinds returned 0 for "churn renewals salesforce onboarding" (7 days), but 27 to 1,163 for adjacent titles (implementation, onboarding, renewals, account manager). This needs no server inference. Precision varies: "renewals manager" also matched a renewable-energy HSE job.

## 2. Evidence

### 2.1 How agents connect (C)

| Runtime | Remote MCP | Auth | Limits | Skills |
|---|---|---|---|---|
| Claude (web, desktop, mobile, Cowork) | Custom connectors on Free (one only), Pro, Max, Team, Enterprise [1] | None, OAuth (CIMD/DCR/own client), or header key [1] | Port 443, public internet [1]; result ~150k chars, 240 s [2] | All plans incl. Free; needs code execution on; ZIP upload [3] |
| Claude Code | HTTP server in config or plugin | OAuth/header | 25k-token result default [2] | Skills and plugins |
| ChatGPT | Help: Business/Enterprise/Edu, web only [4]. Developer docs name no plan [5]. Third-party guides say Plus/Pro can via developer mode (conflict, U) | None, OAuth, mixed [5] | SSE or streamable HTTP; unannotated tools treated as writes [5] | Help: Business, Enterprise, Healthcare, Edu [6]. Plugin directory visible on all plans; installing depends on plan, region, role [7] |
| Codex | `[mcp_servers.x] url=` in config.toml [8] | Bearer, headers, OAuth, none | Tool timeout default 60 s [8] | `.agents/skills`, `~/.agents/skills` [9]. Search summary says Codex is on Free/Go too [10] (U) |
| Gemini app | "Add a custom app": 18+, **US**, English, personal account, history on; add on web, then works on mobile [11]. No plan requirement stated | DCR or entered credentials [11]; no-auth support not stated (U) | Not documented | Upload `SKILL.md`, folder or ZIP, 100 MB; no internet-using scripts [12]. Plan requirements differ between help variants (U) |
| Antigravity (replaced Gemini CLI for individuals 2026-06-18 [13]) | `serverUrl`, Streamable HTTP only [14] | None/headers, OAuth PKCE | 180 s per call [14] | `.agents/skills` per community guide (U) |

Directory gates:
- Claude: anyone on a paid plan can submit; listed plugins reach Free users [15]. Developers must "own or control any API endpoint... their Software connects to, as well as any external resources it retrieves or renders" (plugins may also use approved directory connectors). Instructional software must not call other tools or resources "unless requested and intended by a user" [16]. A skill that sends agents to third-party boards needs care (I).
- OpenAI: verified identity, privacy and terms URLs [17]; guidelines 3.5 as above [18]. A search summary says public skills-only submission is limited to selected publishers (U).

Fetching limit: Anthropic's **API** web-fetch tool fetches only URLs already present in user messages or client tool/search results (not MCP connector results), and does not render JavaScript [19]. Whether consumer apps behave the same is untested (U). This threatens "directory returns a slug, user's agent fetches the ATS API".

### 2.2 Existing job MCPs (T unless noted)

| Server | Access | Does well | Does badly |
|---|---|---|---|
| workfinds.app/mcp | Open | Posted-within filter, ISO `posted_at`, ATS apply URL (Workday in both samples), actionable errors, says it re-checks listings [20] | Rejected "Columbus, OH" and bare "Columbus"; title/company keywords only; Dayton "forklift" 7 days = 0 although US-wide total was 2,000+ |
| mcp.dice.com/mcp | Open | 1/3/7-day filter, rich filters | Tech board: "registered nurse, Columbus OH, 30 mi" gave 2 remote California-licence contract posts |
| findmyremote.ai/api/mcp | Open | Dates, apply URLs; says 3 re-checks a day [21] | Remote/hybrid only; no date filter in its schema |
| Stapply, arihaan, findyourrolefirst, rolev | 401 without account | not tested | Sign-up friction |
| Indeed (Claude) [22] | Indeed login | Official; search, detail, resume, company | Beta; documents no date filter |
| ZipRecruiter (Claude, ChatGPT) [23][24] | Official | Official | Not tested (U) |

The official MCP registry search for "job" filled its first page of 100 with more behind it (not all job search) [25]. A third-party directory read reports no Gemini job-board connector and no LinkedIn job-search connector [24].

**Skills.** career-ops (MIT; GitHub API showed 91,342 stars, pushed 2026-12-28) is strong: CV scoring, zero-token Greenhouse/Ashby/Lever scanner, date filters, liveness checks, and an explicit warning that web-search hits "can be weeks stale" [26]. It assumes a terminal and local files, so it does not serve a phone user on Claude or ChatGPT (I). A local prior-art skill, `jobfind-handoff`, has good honesty rules (search results are clues, not availability proof; unknown stays unknown) but needs Python. Borrow the rules, not the runtime.

### 2.3 Queries and deep links (D)

| Recipe | Result (T) |
|---|---|
| `site:boards.greenhouse.io OR site:job-boards.greenhouse.io "customer success manager" ...` | Mostly Greenhouse, but aggregators leaked in; no December dates |
| Same intent with a domain allow-list on Ashby, Lever, Greenhouse | Clean posting URLs; mostly dead (finding 1) |
| `registered nurse Columbus Ohio ... posted this week` | Aggregator list pages, some from May/June |
| `"registered nurse" Columbus site:myworkdayjobs.com` | Operator ignored: zero Workday URLs |
| `RN staff nurse Columbus Ohio` + allow-list of myworkdayjobs, icims | Excellent employer discovery (OhioHealth, Nationwide Children's, OSU) |
| `forklift operator Dayton Ohio jobs after:2026-12-15` | Date operator had no visible effect; mid-2026 results |
| `... site:linkedin.com/jobs/view` | Zero LinkedIn results |

Dead-link detail: Ashby 2 of 8 open, Lever 0 of 5, Greenhouse 2 of 16. For the Greenhouse companies I spot-checked and Lever's, the board itself answered, so 404 meant the job was gone. An Ashby unlisted job would be counted as absent. Four Workday detail requests got 403 or 429, so I stopped; Workday liveness is unverified.

**Operators.** Google documents `site:`, `-`, quotes, `before:`/`after:`; the date operators refer to when a document was *last updated*, not posted [27]. Agent search tools differ: prefer the tool's domain filter, and never assume operators are honoured.

**Deep links are for the human to click.** LinkedIn prohibits bots and extensions that scrape or automate [28]. Indeed's terms prohibit automated access, naming agentic AI, without written permission [29].

| Link | Status |
|---|---|
| `linkedin.com/jobs/search/?keywords=&location=&f_TPR=r86400&f_WT=2&f_JT=F,P,C` | Third-party documented only [30]; treated as hints. Not tested |
| `indeed.com/jobs?q=&l=&fromage=7&sort=date` | Third-party documented only [31]. Not tested |
| USAJOBS `data.usajobs.gov/api/Search?DatePosted=0..60` | Official, needs a key and email header [32] |

### 2.4 Resume to queries, with no inference from us

The skill instructs the user's agent to:
1. Extract *evidence* from the resume: tasks, tools, credentials, years, domain. Separate hard constraints (place, licence, schedule, pay) from preferences. Never send the resume to our server; send only titles and filters (data minimization is also a directory rule [16][18]).
2. Form 3 title families: same job under other names; adjacent jobs sharing most tasks; step-across jobs needing one gap, stated. O*NET job titles (CC BY 4.0, credit USDOL/ETA and mark changes [33]) can ground this as a static reference file.
3. Query each title by place and recency across whatever is available, in order: official connectors the user already has, open job MCPs, our connector, web search, then click-through links.
4. Match requirements only after retrieval, by reading each posting: met / missing / unknown, with a quote. Hard-constraint failures exclude.
5. Verify before ranking. Report date and check status per job. Ask the user whether to widen.

**Date trust ladder.** (1) Publish/created field from the ATS or job API (`first_published`, `publishedAt`, `createdAt`, `postedDate`), checked live today. (2) The page's JobPosting `datePosted`, which Google says should be the original date [34]. (3) Aggregator `posted_at` or "first seen". (4) Snippet text or `after:` filtering: treat as unknown. Never use `updated_at` as posted. Reposts can reset any of these (I).

### 2.5 Packaging one bundle

Follow the Agent Skills spec: folder name equals `name` (64 chars max, lowercase/hyphens), `description` 1,024 max, body under about 500 lines, extras in `references/` [35]. Gemini uploads one skill at a time [12], so ship **one** skill.

```
us-job-search/
  .claude-plugin/plugin.json   # Claude [15]
  .mcp.json                    # {"mcpServers":{"x":{"type":"http","url":"https://..."}}}
  plugin.json                  # OpenAI portable manifest [36]
  mcp.json                     # OpenAI portable, transport type per server [36]
  skills/us-job-search/SKILL.md
  skills/us-job-search/references/{titles,query-recipes,date-trust}.md
  README.md  LICENSE
```
Also release the skill folder as a ZIP (Claude, Gemini upload) and document copy to `.agents/skills` (Codex, Antigravity). OpenAI's repo marketplace also accepts `.claude-plugin/marketplace.json` [36]. Antigravity wants `serverUrl` in its own config. I have not validated this layout in any runtime (U).

## 3. What breaks the premise

- **"Any user, any runtime, free"** does not hold for custom ChatGPT connections per official help. Gemini app is US-adults-only and English for custom apps. Claude Free allows one custom connector, which competes with whatever else the user connected.
- **"Reach" is not delivery.** Recipes returned dead or undated results; LinkedIn and Indeed cannot lawfully be driven by the agent. A link we hand over is not coverage we can count.
- **"User side fetches live postings"** is unreliable: URL-provenance rules, no JavaScript, and refusals (Workday 403/429).
- **Directories want first-party or authorized access.** The most router-like design is the least listable.
- **Differentiation is weak** for plain title search: open MCPs and official connectors exist. What is still missing, on my limited testing: a phone-friendly, runtime-neutral skill that expands titles, combines sources, and refuses to call anything fresh without a check.

## 4. Recommendation

Make the **skill** the product and the connector optional. Order of work: (a) one instruction-only skill; (b) a small read-only MCP over data we are entitled to serve (our approved boards, plus a directory of employer careers URLs), with no resume input, returning full URLs and `checked_at`; (c) publish in Claude's directory first; treat ChatGPT as later and conditional. Point to third-party MCPs as options the user chooses to add, after reading their terms; do not proxy them.

**Smallest test (one or two days, no hosting).** Write the skill. Take 10 synthetic profiles (nurse, CDL driver, retail part-time, warehouse, customer success, bookkeeper, electrician, admin contract, teacher, software) in named cities. Run each on Claude Free on a phone, ChatGPT Free/Plus, and the Gemini app, with and without the skill. A person checks the top 10 per run: open on the employer page, posted within 14 days, meets hard constraints. **Pass (proposed):** at least 7 of 10 meet all three, for at least 7 of 10 profiles, on at least two runtimes, and the skill beats no-skill. Also record whether each runtime can fetch a Greenhouse API URL from a tool result. If existing MCPs plus the skill pass, building the router index is unnecessary.

## 5. Unverified and gaps

- No test inside consumer Claude, ChatGPT or Gemini; all platform claims are from docs or search summaries.
- ChatGPT Plus/Pro custom MCP, skills-only submission, Codex plan access, Gemini skill plan requirements, Gemini no-auth MCP: conflicting or unconfirmed.
- Search tests ran on one engine (not Google) with one run per query; rerun on each runtime before relying on the 86%.
- Workfinds listings were not checked against Workday; its terms and rate limits were not reviewed. Its `posted_at` accuracy is unverified.
- LinkedIn and Indeed links were not opened (by rule).
- Official connectors (Indeed, ZipRecruiter) not exercised.
- Summaries can misattribute: one reported a customer-success role at a URL whose API record is a machine-learning role.

## Sources

1. https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
2. https://claude.com/docs/connectors/building
3. https://support.claude.com/en/articles/12512180-use-skills-in-claude
4. https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
5. https://developers.openai.com/api/docs/guides/custom-mcp-server
6. https://help.openai.com/en/articles/20001066-skills-in-chatgpt
7. https://help.openai.com/en/articles/20001256-plugins-in-chatgpt
8. https://learn.chatgpt.com/docs/extend/mcp
9. https://learn.chatgpt.com/docs/build-skills
10. https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan
11. https://support.google.com/gemini/answer/17209137
12. https://support.google.com/gemini/answer/17094296
13. https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/
14. https://antigravity.google/docs/mcp/
15. https://claude.com/docs/plugins/build.md
16. https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy
17. https://developers.openai.com/plugins/deploy/submission
18. https://developers.openai.com/plugins/plugin-guidelines.md
19. https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool
20. https://workfinds.app/llms.txt
21. https://findmyremote.ai/llms.txt
22. https://docs.indeed.com/mcp
23. https://ziprecruiter-investors.com/news/news-details/2026/ZipRecruiter-Expands-AI-Powered-Job-Search-with-Claude-Integration/default.aspx
24. https://blat.ai/en/blog/2026-11-job-connectors-in-ai-assistants (third party)
25. https://registry.modelcontextprotocol.io/v0/servers?search=job&limit=100&version=latest
26. https://github.com/career-ops-hq/career-ops (README, modes/scan.md, LICENSE)
27. https://support.google.com/websearch/answer/2466433
28. https://www.linkedin.com/help/linkedin/answer/a1341387 (read via search summary)
29. https://www.indeed.com/legal (read via search summary only)
30. https://www.trykondo.com/blog/linkedin-job-search-hacks (third party, via search)
31. https://serpapi.com/indeed-jobs-api (third party, via search)
32. https://developer.usajobs.gov/api-reference/get-api-search
33. https://www.onetcenter.org/license_db.html
34. https://developers.google.com/search/docs/appearance/structured-data/job-posting
35. https://agentskills.io/specification
36. https://developers.openai.com/plugins/build/plugins
