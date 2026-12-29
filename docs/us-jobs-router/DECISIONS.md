# US jobs router: decisions

Owner decisions, 2026-12-29. Design direction approved by the owner; the local build may start. Publishing needs the bar in BENCHMARK.md and the owner's go-ahead.

| # | Decision |
|---|---|
| 1 | This is a router, not a job store. Success: any US job seeker's agent finds good recent matches or says where it could not look. |
| 2 | The user's own agent does the reasoning. We fund no inference and do not score people against jobs. |
| 3 | The search goes through several steps: hosted index, employer directory/ATS, search recipes, skill. |
| 4 | No 2-hour refresh. Check that a posting is live when it is about to be shown. |
| 5 | The server may fetch permitted sources while answering a question. |
| 6 | LinkedIn and Indeed: searches and links only. The repo's ban on naming them is lifted. |
| 7 | SmartRecruiters boards are suspended (its API robots.txt disallows us). |
| 8 | Reuse openly licensed indexes and lists, with citation. |
| 9 | Employers need a short hiring summary. Build it two ways and keep the one that tests better. |
| 10 | Test with fictional people across occupations: a small batch first, then hundreds, on Pi, OpenCode and Claude. |
| 11 | Separate from OH SHI. Launch with the skill plus a small public MCP. |
| 12 | A plain request is enough; a resume is optional. |
| 13 | Put the best opportunities first: new postings, and few applicants where a source states the number. |
| 14 | It must be considerably better than asking an agent in plain language, over at least 20 profiles. |
| 15 | Claude (Opus, Sonnet) and Pi (DeepSeek V4.1 Flash) build. Droid reviews independently with the Elephant-Goldfish method; work repeats until Droid's bar is met. |
| 16 | Newest first. Asked whether meeting the stated requirements should come before newness, the owner chose newest first (2026-12-29). Must-haves still decide what is shown. |
| 17 | Start building (owner, 2026-12-29) after 13 plan reviews, although the plan never had two clean rounds in a row. Droid reviews each phase's code instead. Phases that do not depend on each other are built at once; none is accepted before its review passes. The benchmark rules are reviewed again before any scored run. |
| 18 | Kimi K3.1 Pro, high reasoning (Droid Core) is the backup reviewer and judge when Droid's GPT allowance runs out, so that work is not interrupted (2026-12-29). Its reports are marked as such. Chosen from Artificial Analysis after the owner turned down GLM-5.3: the highest-scoring open model there, and not the model our workers and second judge use (DeepSeek). |
| 19 | No Exa key. Agents are tested with their own web search: Claude, OpenCode, OMP. Pi has none, so it is tested with the router only (2026-12-29). |

## Licence notes
- `kalil0321/ats-scrapers` / Stapply: code MIT; dataset CC0 except posting text, which must not be republished.
- `Riley-Dorrington/job-board-aggregator`: code MIT, but company data is CC BY-NC 4.0. Do not import it.
- OH SHI board list: built from CC BY 4.0, public-domain, MIT and Apache-2.0 lists; carry its credits over.
- O*NET 31.1: CC BY 4.0, attribution required.
- US Census 2024 place gazetteer: public domain.
