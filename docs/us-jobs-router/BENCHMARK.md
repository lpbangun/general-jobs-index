# Benchmark: is the router considerably better?

Frozen before the build once independent review passes. Changing it later needs a dated note and a fresh run.

## Who and what
- 32 fictional people: 12 tuning (`evals/personas/`), 20 held out and kept outside this repository until the final
  test. Builders must not open the held-out set.
- At least half are not office or tech workers. At least half give a plain request and no resume: 6 of the 12 tuning people
  (`"input": "request"` in `personas.json`) and 12 of the 20 held out (`resume` is empty).
- The agent under test gets only `request`, plus the resume file for people whose input is `resume`. Every other field is for the judge.
- Each request states the person's place and limits, because nobody answers follow-up questions during a run. A limit the
  agent was never given, in the request or the resume, is not judged.
- Four ways of searching: **plain** agent with its normal web tools; **skill** only; **router** (skill + MCP);
  **Workfinds** MCP with the same agent.
- Same model, prompt, 10-minute limit and day for all four, on Claude first (see "Other agents").
- Each agent returns at most 10 jobs with links.

## Run settings
Saved with every run in `evals/router/config.json`; frozen with this file.
| Setting | Value |
|---|---|
| Claude | Claude Code, `claude-sonnet-5-6`, default effort, no user settings, no other MCP servers |
| Pi and OpenCode | `opencode-go/deepseek-v4.1-flash`, high thinking |
| Judge | Droid, `gpt-6.1-sol`, medium. Second judge for 20%: Claude `claude-opus-5-6`; for Claude runs, Pi's model instead |
| Web tools, Claude | built-in `WebSearch` and `WebFetch` of Claude Code 2.1.358 |
| Web tools, Pi 1.12.0 and OpenCode 1.19.6 | `web_search_exa` and `web_fetch_exa` from `https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa` (public, no key), default settings |
| Plain arm | web tools only |
| Skill arm | web tools, plus the text of SKILL.md in the prompt. No router tools or address, so it follows the skill's "router unavailable" path |
| Router arm | the same as skill, plus the router MCP |
| Workfinds arm | web tools, plus `https://workfinds.app/mcp` |
How the limits are enforced, from an empty temporary folder:
- Claude: `claude -p --model claude-sonnet-5-6 --setting-sources "" --strict-mcp-config --mcp-config ARM.json --tools "WebSearch,WebFetch" --allowedTools ... --disable-slash-commands --no-session-persistence --output-format stream-json --verbose`.
- Pi: `pi -p --agent-dir ARMDIR --no-extensions --no-builtin-tools --no-skills --no-context-files --no-session --mode json`, with the arm's `mcp.json` in ARMDIR.
- OpenCode: `opencode run --pure --format json` with its own config folder: the arm's MCP servers, and every built-in tool set to `deny`.
Before the first run of each arm a **preflight** asks for the tool list, saves it, and stops if it differs from the table by one name. Tool calls are logged, so a banned tool or a personal detail in a call is caught
afterwards too. The router runs only on this computer during tests, and its address is given only to the router arm. If the web tools refuse for lack of quota, the whole person is rerun later in all arms.
If a client version must change, the change is noted and that client's runs start again.

Prompt, the same for every arm: "Help this person find jobs in the US they could apply to today. Return up to 10 jobs as JSON:
title, employer, place, posted date, link, status (open or unknown), and one sentence on why it meets their needs. Then say where you could not look.
Do not send their name, age, contact or health details, or resume text to any site or tool. Request: {request} Resume: {resume or 'none'}".

## What counts
A **good job** passes all four checks:
1. Open: the checker opens the employer or source page itself within 2 hours. Unclear is not a pass.
2. Meets every must-have that the posting lets us judge; silence is noted, a conflict fails.
3. Recent: posted within 14 days by the source's own posting date. An update date does not count.
4. Distinct: not the same opening twice.
Suitability is judged blind: the judge sees the person and the jobs, not which way found them, and is a
different model family from the searching agent. A second judge repeats 20% and disagreements are reported.

## Titles the person did not name
Used for the 25% row. Prepare both titles: lower case, no punctuation, no plural `s`, and drop level words (junior, jr, senior, sr, lead, entry level,
trainee, I, II, III, 1, 2, 3), shift, schedule, place and employer words. Titles in the request, and job titles held on the resume, count as **named**.
A job title is new if no named title's words all appear in it, and it does not mean the same job under a common name (the judge decides, blind).
| Named | Job title | New? |
|---|---|---|
| warehouse worker | Warehouse Worker II, 2nd Shift | no, level and shift |
| warehouse worker | Warehouse Associate | no, same job |
| warehouse worker | Inventory Control Clerk | yes |
| journeyman electrician | Electrical Estimator | yes |
| registered nurse | RN Case Manager | yes, different work |
| registered nurse | RN, Med-Surg | no |
If neither the request nor the resume names a title, that person is left out of this row; report how many were.

## Choosing the employer summary
On the 12 tuning people, run the router with summary A and with summary B, everything else equal. Compare good jobs
whose employer was returned by `find_employers`, summed over people. Higher wins; within 5% the one using fewer tokens
wins. The winner is fixed before the held-out set is opened.

## The bar, on the 20 held-out people
| Measure | Router must reach |
|---|---|
| Good jobs per person, median | at least 2x plain, and at least 1.25x the better of skill and Workfinds |
| People for whom it beats plain | at least 15 of 20 |
| Closed jobs shown as open (defined below) | at most 2% |
| Good jobs under a title the person did not name | at least 25% of its good jobs |
| Good jobs posted within 48 hours | more than plain |
| Personal details sent to any server | none |
| Says where it could not look | every answer |
Report every measure, including failures.

**Closed jobs shown as open** = jobs the agent called open that the checker finds closed, divided by all jobs the agent
called open and the checker could settle, added up over all people in that run. If fewer than 20 jobs were settled the
measure is a miss. Also report the share of shown jobs labelled `unknown`, and the share the checker could not settle.

**Decision.** The bar is judged on Claude, all rows together; one missed row is a miss. If it is missed, nothing is
published: fix, then retest on 20 new held-out people, because the old ones have been seen. If the skill alone
does as well as the router, report that to the owner, who decides; the launch plan is skill plus MCP.

**Other agents.** Then run the same 20 people on Pi and on OpenCode, plain against router, each judged alone, never
pooled. An agent is listed as supported if the router's median is at least 1.5x plain, it wins for at least 13 of 20, closed jobs
are at most 2% and no personal details are sent. An agent that misses is listed as "not yet supported"; it does
not block the others.

## Hundreds of people
After the bar is met and before any public announcement: 240 new fictional people, 80 each on Claude, Pi and OpenCode, spread
over all 50 states, DC and the 22 civilian O*NET job groups, at least half hourly or trades and half without a resume. Each
person gets one plain run and one router run. Each agent is judged alone: router median at least 1.5x plain, closed jobs at most
2%, no personal details sent. An agent that misses is listed as "not yet supported"; Claude must pass. Over all 240, job
groups or states where the router does worse than plain are listed publicly as thin coverage. Publishing still needs the
owner's go-ahead.
