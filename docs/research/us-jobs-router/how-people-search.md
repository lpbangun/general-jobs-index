# How people use AI to look for jobs, and where it fails

Accessed 2026-12-29. **F** = fact from the linked source, **E** = my estimate, **G** = guess/judgement. "Search summary" = seen only through web search, page not opened.

## Bottom line
- Using AI in a job search is common. Using it to *find openings* is measured much less.
- I found no measured failure rate for consumer assistants on job search.
- Newer is better, modestly. No study I found compares newness with closeness of fit head to head.
- DESIGN.md's "41% of applications arrived by 48 hours" does not match the paper I take it to cite: it says **45% by 48 hours, 60% by 96 hours**, on a tech job board in 2012-2017 ([Davis and Samaniego de la Parra](https://hoover-s3-website.s3.us-west-2.amazonaws.com/s3fs-public/research/docs/24102-Davis-Samaniego%20de%20la%20Parra.pdf)). Fix it.

## 1. What people ask

Survey context (F, definitions differ):
- OpenAI: about a third of ~13,000 sampled users used ChatGPT at least once for job search; resume/cover letters about a third of job-search chats, career research near 30% ([OpenAI](https://openaiglobalaffairs.substack.com/p/finding-work-with-ai), May 2024-July 2025).
- Greenhouse: 77% of 1,200 US seekers used AI somewhere in their search ([coverage](https://www.recruitingnewsnetwork.com/posts/greenhouse-report-77-percent-of-u-s-job-seekers-used-ai-and-most-now-try-to-sound-less-like-it)).
- [Gdoc.io](https://www.globenewswire.com/news-release/2026/08/19/3347435/0/en/36-of-job-seekers-use-ai-in-their-search-and-half-never-tell-employers.html): 36% of 500 (search summary).

**Gap:** Reddit is closed to my search tool, and I found no verbatim first-hand request from an hourly worker or a person without a resume. Rows marked "suggested" are not evidence of what people type. Paraphrased:

| # | Request | Type and source |
|---|---|---|
| 1 | "software engineer jobs in USA since last week" | typed query, [JobSpy #302](https://github.com/speedyapply/JobSpy/issues/302) |
| 2 | "data analyst jobs remote" | typed query, same |
| 3 | Every day, find recent software jobs on public boards and company sites | user report, [OpenAI forum](https://community.openai.com/t/chatgpt-plus-scheduled-tasks-repeatedly-fail-to-perform-web-searches-while-potentially-consuming-paid-usage-quota/1420585) (summary) |
| 4 | Find embedded/firmware roles in my market (Singapore) | user report, [career-ops #373](https://github.com/career-ops-hq/career-ops/issues/373) |
| 5 | Backend roles, last 30 days, no agencies, few applicants | user writeup, promotes a tool, [DEV](https://dev.to/kevinhall/job-search-in-claude-code-half-of-us-backend-postings-were-copies-1f9j) |
| 6 | Why did the search miss a job I found by hand? | user request, [#4848](https://github.com/career-ops-hq/career-ops/issues/4848) |
| 7 | Find the few engineering roles among a retailer's thousands of store jobs | user request, [#7917](https://github.com/career-ops-hq/career-ops/issues/7917) |
| 8 | Show and filter full-time, part-time, contract | user request, [#6819](https://github.com/career-ops-hq/career-ops/issues/6819) |
| 9 | Find jobs that fit my profile | suggested, [Indeed app help](https://www.indeed.com/help/job-seekers/articles/43197872743565-about-the-indeed-app-on-chatgpt) |
| 10 | Explain this job at a 6th-grade reading level | suggested for caseworkers, [OpenAI Academy](https://academy.openai.com/public/resources/helping-job-seekers-with-chatgpt-2025-12-03) |
| 11 | Match my client's paid, unpaid, home and volunteer experience to this job | suggested, same |
| 12 | Practise with me for an entry-level warehouse job | suggested, same |

G: expect short, title-plus-place requests with follow-up constraints. Test this with the benchmark personas; do not assume it.

## 2. Where it fails

| Failure | Evidence | How common |
|---|---|---|
| Closed or old posts | All of one user's scan results were closed ([#373](https://github.com/career-ops-hq/career-ops/issues/373)); dead posts resurfaced ([#3891](https://github.com/career-ops-hq/career-ops/issues/3891)). A sibling report here (`agents-and-search.md`, not re-verified) found 25 of 29 search-found ATS links dead | No representative rate. n=29 is indicative only |
| Invented links | A [preprint](https://arxiv.org/html/2609.19244v1) puts hallucinated citation URLs at 1-2% in general web search | No job-specific rate |
| Closed vs unreadable confused | A failed fetch was stored as "expired" for good ([#534](https://github.com/ai-job-search-dev/ai-job-search/issues/534)); "This role is closed" read as uncertain ([#4175](https://github.com/career-ops-hq/career-ops/issues/4175), 111 of 111 on one board) | Tool bugs; no population rate |
| Blocked sites | ZipRecruiter 403 ([JobSpy #302](https://github.com/speedyapply/JobSpy/issues/302)); Indeed blocks plain HTTP clients ([#8416](https://github.com/career-ops-hq/career-ops/issues/8416), filed by a vendor) | No rate |
| Sign-ins | LinkedIn often returns a login wall ([#535](https://github.com/ai-job-search-dev/ai-job-search/issues/535)); the Indeed app needs an account | No rate |
| Narrow titles / title filters | Misses and false matches ([#4848](https://github.com/career-ops-hq/career-ops/issues/4848), [#3103](https://github.com/career-ops-hq/career-ops/issues/3103)) | None found |
| Scheduled search silently not searching | [Forum report](https://community.openai.com/t/chatgpt-plus-scheduled-tasks-repeatedly-fail-to-perform-web-searches-while-potentially-consuming-paid-usage-quota/1420585) (summary), 75% in a tiny test | Anecdote |
| Invented jobs in chat | No first-hand source I could verify | No evidence either way |

## 3. Signals of newness and low competition

| Signal | Available from | Caveat |
|---|---|---|
| Posting date | [Greenhouse](https://docs.greenhouse.io/job-board.html) `first_published` (shown on single-job retrieval); Lever `createdAt`, Ashby `publishedAt` (third-party references, search summary); [USAJOBS](https://developer.usajobs.gov/api-reference/get-api-search) `PublicationStartDate`; page `datePosted`, which [Google](https://developers.google.com/search/docs/appearance/structured-data/job-posting) defines as the original date | Employer-controlled. `updated_at` is not a posting date |
| Closing date | USAJOBS; `application_deadline`; `validThrough` | Often absent |
| First seen | Only from our own repeated snapshots | Means "first seen by us", not new |
| Reposted | Infer: same employer, title, place seen earlier | G. No official LinkedIn definition found |
| Applicant count | LinkedIn: [Premium insights](https://www.linkedin.com/help/linkedin/answer/a563146) need 3+ applicants and count click-throughs, not completed applications, for external sites; [filters](https://www.linkedin.com/help/linkedin/answer/a507441) include "Under 10 applicants" and past 24h/week/month | The user sees it; we cannot collect it. I found none in ATS or USAJOBS docs |

## 4. Newness or fit?

### Evidence, by strength
**Experimental**
- Timing: [Zhang, 2026 working paper](https://saichriszhang.github.io/files/JMP_SaiZhang.pdf), reanalysing a correspondence experiment: 83,643 fictitious applications, 11,114 entry-level vacancies, 108 large US firms. Resume content randomized. First-half applications got 1.16 points more employer contact on a base of about 24% (about 5% relative); each day earlier added 0.40 points. Mechanism: firms start contacting before all applications arrive. Limits: not peer-reviewed; contact, not hire; order *within the experiment's few days*, not posting age.
- Resume strength: [Bertrand and Mullainathan](https://web.mit.edu/cortiz/www/Diversity/PDFs/Bertrand%20and%20Mullainathan,%202004.pdf) (2004; Boston and Chicago; sales, admin, clerical, customer service; search summary): stronger resumes about 11% vs 8.5% callbacks for white-named applicants. This is quality, **not** match to the posting.
- Applicant counts: [Gee](https://docs.iza.org/dp10372.pdf), LinkedIn experiment, ~2.3 million seekers (search summary): showing the count changed whether people applied. It does not show that a low count raises one person's odds.

**Descriptive (not causal)**
- Arrivals (Davis, Dice.com tech, 7.5M postings): share within 48 hours was 50% for developers, 30% help desk, 29% sales, 24% electrical engineers. Occupations differ in how fast applicants arrive, not necessarily in the value of being early.
- Dutch vacancies ([van Ours and Ridder](https://pure.rug.nl/ws/portalfiles/portal/602536976/Vacancies_and_the_Recruitment_of_New_Employees.pdf), 1992, summary): most applicants arrive early and long durations are mainly selection, so "still open" may not mean "still considering newcomers".

**Vendor claims (do not rely on)**
- "8x more interviews in 96 hours" (TalentWorks, ~1,600 applications): original not found.
- [Greenhouse](https://my.greenhouse.com/blogs/what-really-happens-after-you-apply-for-a-job): most recruiters review in arrival order (no sample given).

### How long postings stay open
I found no current official duration by industry (the DHI-DFH series ended in 2018). E: openings divided by one month's hires, [BLS JOLTS](https://www.bls.gov/news.release/jolts.a.htm), October 2026 preliminary, as a rough persistence proxy, not days:

| Industry | Openings/hires (thousands) | Ratio |
|---|---|---|
| Construction | 259/378 | 0.7 |
| Accommodation and food | 611/851 | 0.7 |
| Retail | 756/609 | 1.2 |
| Professional and business | 1,441/1,005 | 1.4 |
| Manufacturing | 543/315 | 1.7 |
| Health care and social | 1,534/658 | 2.3 |
| Finance and insurance | 443/116 | 3.8 |

G: hourly and trades openings turn over faster than health or finance. One month, noisy, and it says nothing about callbacks.

### Recommended rule
Among jobs meeting all of the person's must-haves:
1. First, those where the person also visibly meets the posting's **stated requirements**; then those with a requirement missing or unclear, naming it.
2. Within each group, **newest original posting date first**; undated last.
3. If there is a stated closing date, show it, and flag ones closing within 3 days at the top of their group. For government or other apply-by-deadline hiring, order by closing date instead of age (G: review usually follows closing).

Show the two reasons, e.g. "meets all listed requirements; posted 2 days ago". No score.

**By occupation:** do not vary the rule, apart from deadline hiring. The evidence does not support occupation-specific windows.

**Confidence:** newer helps between otherwise equal applications: moderate to low (one strong-design working paper, entry-level). Fit before newness: **low**, a judgement that a missing requirement probably costs more than a few days. No per-occupation difference: low. DESIGN's "low applicant count first" has no outcome support I found and uses a click count; show it, do not sort on it.

### What we could measure
- Posting lifetime by occupation and state, from daily index snapshots (first seen to gone). Cheap; no personal data. "Gone" is not "hired", and source refresh gaps must be excluded.
- Not the callback effect: E, detecting 1.16 points on a 24% base (80% power, 5% test) needs about 21,000 applications per group; a 10-point difference needs about 290. A small voluntary tally cannot settle this.

## 5. Six changes to the skill
1. **Intake without a resume or title.** Ask only what changes results: place and travel, hours/shift and pay floor, and "what have you done, paid or not?". Show the title families and let the person correct them.
2. **Two kinds of constraint.** Keep user must-haves and posting requirements apart; mark unstated full/part-time, shift or pay as "not stated", never matched.
3. **Only tool-returned links.** Verify the exact posting. Closed, unknown and blocked stay distinct; a failed fetch is never "closed".
4. **Replace the 48h/7d/30d tiers and count tie-break** with the rule above. Show the actual date; label `first seen` and `reposted` as such.
5. **Hand off blocked sites.** Give filtered links (LinkedIn past 24h, optionally under 10 applicants), say they are unchecked, and offer to check a posting the person pastes.
6. **Report the search.** State which titles and sources ran, what returned nothing and what was blocked. On a repeat run, show only new items and say plainly if no live search occurred.
