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

## Proposed to the owner; not in force
- **Order of results.** Decision 13 asked for new and low-applicant jobs first, and later for market evidence on newness
  against fit. The evidence is thin (DESIGN.md). Proposal: must-haves decide what is shown, stated requirements met come first,
  then newest; applicant counts are shown but not sorted on. Until the owner agrees, decision 13 is what gets built.

## Licence notes
- `kalil0321/ats-scrapers` / Stapply: code MIT; dataset CC0 except posting text, which must not be republished.
- `Riley-Dorrington/job-board-aggregator`: code MIT, but company data is CC BY-NC 4.0. Do not import it.
- OH SHI board list: built from CC BY 4.0, public-domain, MIT and Apache-2.0 lists; carry its credits over.
- O*NET 31.1: CC BY 4.0, attribution required.
- US Census 2024 place gazetteer: public domain.
