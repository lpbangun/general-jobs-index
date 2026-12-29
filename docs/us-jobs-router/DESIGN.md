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
1. `new`: original posting date within 48 hours. 2. `recent`: within 7 days. 3. `older`: up to 30 days. Undated last.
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
