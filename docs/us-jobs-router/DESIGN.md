# US jobs router: proposed design

Status: direction approved 2026-12-29; under independent review before build.

## Promise
Describe the work you want, or give your agent a resume. It finds recent US openings, including under job
titles you would not have searched, checks which are still open, and says where it could not look.

## The steps an agent follows
1. **Understand** (skill, on the user's side). Resume or request -> must-haves, abilities, 3-6 title families.
   Names, ages, health details and resumes never leave the user's agent.
2. **Hosted index** (`search_jobs`). Recent US openings from open data, newest first, across all title families.
3. **Employer directory** (`find_employers`). Who is hiring for this kind of work here, with a short hiring
   summary and a link to their own careers page.
4. **Search recipes** (`search_recipes`). Ready searches and links for LinkedIn, Indeed, USAJOBS, state job
   banks and Google. Links only; results are labelled as unchecked.
5. **Check** (`check_jobs`). Every job about to be shown: `open`, `closed` or `unknown`, with the time checked.
   Closed jobs are dropped. `unknown` is shown as unknown.
6. **Answer.** Suitable jobs in priority order (below), why each meets the must-haves, and what was not covered.
   No fit scores.

## Which jobs come first
This is decision 13, and it is what gets built. Must-haves decide what is shown. Then:
1. `new`: original posting date within 48 hours. 2. `recent`: within 7 days. 3. `older`: up to 30 days. Postings whose source gives no date are not in the index; `not_covered` says so.
Inside a group: a low applicant count first, if a source we may read states one, then newest.
Beside each job give its date and any stated requirement the person does not clearly meet. No score.
- Applicant counts are never estimated; most sources state none. The person can see LinkedIn's by opening the link.
- An updated date is not a posting date. A re-dated posting keeps its first date and is marked `redated`.
- Show a stated closing date, and point out jobs closing within 3 days.

What the evidence says (docs/research/us-jobs-router/how-people-search.md): newer helps modestly. In an unreviewed 2026
study of 83,643 test applications, the earlier half got about 5% more employer contact. On a tech job board, 45% of
applications went to postings under 48 hours old (Davis and Samaniego). No study found compares newness with fit. A
different order is proposed to the owner in DECISIONS.md; it is not part of the build.

## Where the data comes from
| Source | Use | Measured 2026-12-29 |
|---|---|---|
| Stapply open dataset (CC0 except posting text) | Main index and employer directory | 3,614,155 US rows; 1.18M in 30 days; 252K in 7 days |
| US Census place list (public domain) | Searching by distance from a town | 32,000 places |
| OH SHI MCP | Startup jobs, named to the agent as a second source | 23,434 open jobs |
| O*NET 31.1 (CC BY 4.0) | Title families | 54,295 titles |

SmartRecruiters rows are left out. Posting descriptions are never republished.

## How it stays free
- A daily job reads Stapply's file and writes small static files; CONTRACT.md gives the exact layout, limits and
  tool inputs. Cloudflare serves static files free (20,000 files, 25 MiB each). There are no database writes.
- One small Worker answers calls without sign-in and checks single postings, never whole boards.

- **Daily limit.** Cloudflare's free plan allows the whole account 100,000 Worker calls a day; static files are not counted. A full job hunt is
  about 10 calls (connect 2, titles 1, searches 3, employers 1, recipes 1, checks 2). We keep 10,000 calls for the existing Worker, so about
  9,000 job hunts a day fit. Each calling address gets 30 calls a minute and there is no other guard, so a determined abuser could use up the day.
- **When it runs out,** calls get an error until 00:00 UTC. `/skill.md`, `/llms.txt` and `/` are plain static files and stay up. The skill then uses the
  agent's own web tools and says the index was unavailable. If real use nears the limit, the owner chooses: the $5 a month plan or lower limits.

## Other designs considered
| Design | Why not |
|---|---|
| D1 database | A daily replacement of 1.1M rows is over ten times the free 100,000 row writes a day; an old snapshot would also need cleaning up |
| Static files searched by the agent itself, no Worker | A search needs 18-35 binary files, up to 1 MB each. Most agents cannot decode them, and the text would fill their context |
| Readable static pages per title and state | Titles combine freely with towns, dates and types; pages would be large or incomplete. Agents without a shell could not filter them |
| Ask job sites live, no index | Employers must be known first, each board is a separate slow request, and 50 requests per call cannot cover a state |
| Stapply's file queried directly from the Worker | It is one large Parquet file; 10 ms of CPU cannot decode it |
| Skill only, no server | Costs nothing and is tested as its own arm, but finds only what a web search surfaces. The owner chose skill plus MCP |
| Paid job APIs (Treg, Monid, JobsPipe) | Every search costs money or needs the person's own account |
The price of the chosen design: our own file format, a daily build, and data up to a day or two old, which the live check partly covers.

## Employer summaries: two versions to compare
- **A, counts:** recent postings by kind of title and town, newest date, stated pay.
- **B, examples:** the 8 newest titles with towns and dates.
Both come from data we already have and cost nothing. Winner: the one that leads agents to more suitable live
jobs on the 12 tuning people (rule in BENCHMARK.md), chosen before the held-out test.

## Test before publishing
See BENCHMARK.md. Same people, model and time limit for each way of searching.

## Learned from others
docs/research/us-jobs-router/treg-and-monid.md: at most 3 jobs per employer on a page, unstated job types kept and labelled, a narrow and a wide
search, and a suggested next step in every answer.

## Existing code
The router is new, separate code (CONTRACT.md). It does not reuse the old normalisation, because that treats a
Greenhouse update date as a posting date. The old Worker, tables and ingest stay frozen. Delete the discovery pilot and scheduler only after the test passes and the
owner agrees.

## Known weak spots
- Thin coverage in the last 14 days: Hazard KY 4 matches, Chicago graphic design 5, Boise electrical 9, and
  several of those are the wrong kind of job.
- 44% of recent rows do not state full-time or part-time.
- Many sources (Workday, Paycom and others) may only return `unknown` in the live check at first.
- One outside project supplies most of the index. If it stops, the last index stays up with its date shown, and recipes still work. The OH SHI
  board list (10,801 US/Canada boards) is a possible second source; it is not used in version 1.
- ChatGPT: sources conflict on whether ordinary accounts can add a custom MCP. Needs a hands-on check.
- iCIMS and USAJOBS are missing from Stapply's current data; USAJOBS needs a free API key.
