# US jobs router: proposed design

Status: direction approved 2026-12-29; under independent review before build.

## Promise
Describe the work you want, or give your agent a resume. It finds recent US openings, including under job
titles you would not have searched, checks which are still open, and says where it could not look.

## The steps an agent follows
1. **Understand** (skill, on the user's side). Resume or request -> must-haves, abilities, 3-6 title families.
   Names, ages, health details and resumes never leave the user's agent.
2. **Hosted index** (`search_jobs`). Recent US openings from open data, newest first, across all title families.
3. **Employer directory** (`find_employers`, `list_employer_jobs`). Who is hiring for this kind of work here,
   then their own job board, live.
4. **Search recipes** (`search_recipes`). Ready searches and links for LinkedIn, Indeed, USAJOBS, state job
   banks and Google. Links only; results are labelled as unchecked.
5. **Check** (`check_jobs`). Every job about to be shown: `open`, `closed` or `unknown`, with the time checked.
   Closed jobs are dropped. `unknown` is shown as unknown.
6. **Answer.** Suitable jobs in priority order (below), why each meets the must-haves, and what was not covered.
   No fit scores.

## Which jobs come first
Must-haves decide what is shown. Among those, order by evidence of opportunity, never by a made-up score:
1. `new`: the employer posted it within 48 hours. In one large study 41% of applications arrived by then.
2. `recent`: posted within 7 days.
3. `older`: up to 30 days, still confirmed open.
Within a group: a stated low applicant count first, then newest. Show the reason beside each job.
- Applicant numbers appear only when a source we may read states one. Most employer boards do not. Never
  estimate; say "applicants: not stated". The person can see LinkedIn's count by opening the link.
- An updated date is not a posting date. A job first seen long ago but re-dated is marked `reposted`.
- No date means `date not stated`, placed after `older`.

## Where the data comes from
| Source | Use | Measured 2026-12-29 |
|---|---|---|
| Stapply open dataset (CC0 except posting text) | Main index: title, employer, place, date, link | 3,614,155 US rows; 1.18M in 30 days; 252K in 7 days |
| OH SHI board list (credits carried over) | Employer directory, live boards | 10,801 boards hiring in US/Canada |
| OH SHI MCP | Startup jobs, named to the agent as a second source | 23,434 open jobs |
| O*NET 31.1 (CC BY 4.0) | Title families | 54,295 titles |

SmartRecruiters rows are left out. Posting descriptions are never republished.

## How it stays free
- A daily job (GitHub Actions) reads Stapply's file and writes small static files split by state and title family.
  610,563 US jobs from the last 14 days, without links, take 17 MB as Parquet. Links and JSON will be larger.
- Cloudflare serves static files free. Free-plan limits: 20,000 files, 25 MiB each. No D1 writes, so the
  100,000-a-day write limit no longer matters.
- One small Worker answers MCP calls: no sign-in, 10 ms CPU and 50 outside requests per call. It reads one or two
  small files, and checks single postings rather than whole boards (some boards are 6-14 MB and will not fit).

## Employer summaries: two versions to compare
- **A, counts:** open jobs by title family and place, newest date, pay range if stated.
- **B, examples:** the 8 newest titles with places and dates.
Both come from data we already have and cost nothing. Winner: the one that leads agents to more suitable live
jobs per employer opened, on the same test people.

## Test before publishing
See BENCHMARK.md. Same people, model and time limit for each way of searching.

## Existing code
Keep the ATS parsers, normalisation, URL guards and offline tests. Replace the local-only MCP with a public one.
Freeze the job tables and ingest. Delete the discovery pilot and scheduler only after the test passes and the
owner agrees.

## Known weak spots
- Thin coverage in the last 14 days: Hazard KY 4 matches, Chicago graphic design 5, Boise electrical 9, and
  several of those are the wrong kind of job.
- 44% of recent rows do not state full-time or part-time.
- Many sources (Workday, Paycom and others) may only return `unknown` in the live check at first.
- One outside project supplies most of the index. If it stops, we fall back to the board list and recipes.
- ChatGPT: sources conflict on whether ordinary accounts can add a custom MCP. Needs a hands-on check.
- iCIMS and USAJOBS are missing from Stapply's current data; USAJOBS needs a free API key.
