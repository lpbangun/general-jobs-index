# Reframe: from "index every US job" to "route any US job seeker's agent"

Status: working hypothesis, open to refutation by the research. Not an approved design.

## What the owner asked for
Anyone in the US connects their own agent (Claude, ChatGPT/Codex, Gemini) to a free MCP, describes
what they want in plain language or supplies a resume, and gets routed to fitting, recent jobs:
any industry, ATS or job board; full-time, part-time, contract, remote. The user's own agent
runtime does the reasoning, so we fund no inference. A bundle of skills teaches agents to search.
Open-source job indexes may be reused with citation. Matching should work from requirements and
abilities, not only job titles. Newer jobs come first.

## Premise under attack
Old premise: coverage = rows we store and keep fresh. Result so far: 39 employers, 2,351 stored-open
rows, 0 fresh. Every push for more volume hit the same wall: permissions, refresh cost, freshness.

## Candidate new premise
Coverage = the share of US openings an agent can REACH through us, not the share we host.
1. Hosted index: rows we may store and can afford to refresh.
2. Board directory: employer -> ATS/careers endpoint, industry, location. Small and slow-changing.
   The user's side fetches live postings at question time.
3. Search recipes: query formulas, search operators and deep links for sites we do not store
   (including LinkedIn and Indeed), run by the user's own search tool or browser.
4. Skills: resume -> abilities -> title families -> query plan -> freshness check -> ranked answer.

## Facts about today's system
- Cloudflare Worker + D1, treated as free tier with $0 incremental spend. No query-time fetching in
  `src/serve/`. MCP exists only as a local stdio client (`src/clients/mcp.ts`), not a remote endpoint.
- "Fresh" means verified within 2 hours. Collection is switched off.
- 39 approved boards, 88 pending; permission receipts in `manifest/`.
- Related local projects (read-only): ~/projects/jobfind-handoff, jobsss, oh-shi, skills-vector.
