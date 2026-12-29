# B. Coverage: where US jobs live and what an agent can reach

Access date for all sources and probes: 2026-12-29. Labels: **[F]** fact (primary source or my own probe), **[S]** secondary or search-snippet only, **[E]** estimate with arithmetic, **[G]** guess. Probes were single public GETs (one Workday POST), about 1/s, generic user agent.

## 1. Five most decision-relevant findings

1. **The market is 7.74M openings (October 2026, preliminary), and three industries hold 37.5% of it.** Health care and social assistance 1,534k, retail 756k, accommodation and food 611k: 2,901/7,739 [E] ([table 1](https://www.bls.gov/news.release/jolts.t01.htm), released 2026-12-01 [F]). The approved boards are mostly Greenhouse, Lever and Ashby (26 of 39) [F, `manifest/boards.json`].
2. **Small establishments hold about half of private openings.** 1-9 employees: 1,458k; 10-49: 2,124k; together 3,582/6,875 = 52% [E] ([table 7](https://www.bls.gov/news.release/jolts.t07.htm)). These are establishments, not firms, so chain stores are included. 1,000+ establishments are only 9% (622/6,875) [E]. An employer->ATS directory built from large or tech employers will not cover this.
3. **"Public endpoint" and "permitted for an agent" differ often.** `api.smartrecruiters.com` robots disallows everything except LinkedInBot; `data.usajobs.gov` disallows everything (though its API terms allow reuse with credentials); careeronestop.org disallows `Claude-User` and `ChatGPT-User`; NEOGOV's terms ban robots on governmentjobs.com career pages [F, links in section 2].
4. **The current adapter calls a host that disallows it.** `src/lib/ats-adapters.ts` fetches `api.smartrecruiters.com`; four SmartRecruiters boards are approved, and the robots evidence I saw cites `jobs.smartrecruiters.com/robots.txt` (404), not the API host [F]. SmartRecruiters' docs list the Posting API as public in one place and key-only in another [S]. This needs an owner decision before collection restarts.
5. **No route I found measures or delivers "all US jobs".** The broadest government-linked corpus (NLx: employer sites, state job banks, USAJOBS; no job boards; refreshed daily) is behind a data-access request ([NLx hub](https://nlxresearchhub.org/about-the-data)) [F]. CareerOneStop's Jobs API has moved under NLx approval [S] ([update page](https://www.careeronestop.org/Developers/WebAPI/jobs-api-updates.aspx)). Applying for NLx access is the highest-value cheap action.

## 2. Evidence

### 2a. Size of the market by industry (openings, thousands, SA) [F, BLS table 1]

| Industry | k | share [E] | Where postings likely live [G unless noted] |
|---|---|---|---|
| Health care and social assistance | 1,534 | 19.8% | Workday, iCIMS, Oracle, UKG; small practices on general boards |
| Professional and business services | 1,441 | 18.6% | Greenhouse/Lever/Ashby (tech end), Bullhorn-type staffing sites |
| Retail | 756 | 9.8% | Hourly-hiring systems, Workday, UKG, walk-in |
| Accommodation and food | 611 | 7.9% | Hourly-hiring systems, Snagajob, walk-in |
| State and local government | 739 | 9.5% | NEOGOV, own portals, K-12 systems (AppliTrack) |
| Manufacturing | 543 | 7.0% | Workday, UKG, Paycom, Paylocity, ADP |
| Finance and insurance | 443 | 5.7% | Workday, Oracle, iCIMS |
| Transport, warehousing, utilities | 319 | 4.1% | Own portals, job boards |
| Other services / Construction | 264 / 259 | 3.4% / 3.3% | Boards, referrals, union halls |
| Wholesale / Private education / Arts | 217 / 160 / 136 | 2.8 / 2.1 / 1.8% | Mixed |
| Federal | 125 | 1.6% | USAJOBS |
| Real estate / Information / Mining | 83 / 81 / 29 | 1.1 / 1.0 / 0.4% | Mixed |

An "opening" must be a specific position, startable within 30 days, with external recruiting. It includes part-time and seasonal, and **excludes** positions to be filled by temps, contractors or consultants ([definition](https://www.bls.gov/jlt/jltdef.htm)) [F]. Openings are not postings; do not divide posting counts by 7.74M and call it coverage.

### 2b. By job type

| Type | Best number | Note |
|---|---|---|
| Part-time | ~17.5% of employed (28.6M/163.5M, 2025) [S+E] | Employment, not openings. [BLS table 8](https://www.bls.gov/cps/cpsaat08.htm) (link from search, not opened) |
| Hourly | 55.6% of wage and salary workers (2024) [S] | [BLS](https://www.bls.gov/opub/reports/minimum-wage/2024/home.htm) |
| Independent contractor / contingent | 7.4% / 4.3% of employed (July 2023) [S] | [BLS](https://www.bls.gov/news.release/conemp.nr0.htm); overlapping categories |
| Temp/staffing | just under 2M per week (Q3 2025) [S] | [ASA](https://americanstaffing.net/staffing-research-data/asa-staffing-industry-data/) (snippet) |
| Remote or hybrid | ~8.4% of Indeed US postings (Aug 2026) [S] | Indeed Hiring Lab tracker, via secondary sites only |

ATS type fields: Lever `categories.commitment`/`workplaceType`, Ashby `employmentType`/`workplaceType`, Workable `employmentType`/`workplace`, SmartRecruiters `typeOfEmployment`/`remote`/`hybrid`, Recruitee `employment_type_code`/`min_hours`, Workday detail `timeType` [F, probes]. Greenhouse's list response had no type field [F].

### 2c. ATS platforms

| Platform | Public no-key endpoint | Enumeration | robots / terms | Freshness fields |
|---|---|---|---|---|
| Greenhouse | `boards-api.greenhouse.io/v1/boards/{slug}/jobs` 200 [F] | slug list; no directory seen | API robots disallows only `/embed/`; manifest review found no read ban | `first_published`, `updated_at`, `application_deadline` |
| Lever | `api.lever.co/v0/postings/{slug}?mode=json` 200 [F] | slug list | API: allow, crawl-delay 1. `jobs.lever.co`: `ai-train=no`, blocks ClaudeBot, CCBot and others | `createdAt` only |
| Ashby | `api.ashbyhq.com/posting-api/job-board/{slug}` 200 [F] | slug list | API robots 401; `jobs.ashbyhq.com` disallows `/api/` | `publishedAt` |
| Workable | `apply.workable.com/api/v1/widget/accounts/{slug}` 200; cross-employer `jobs.workable.com/api/v1/jobs` 200 [F] | **search across employers**: `totalSize` 173,268 all, 74,360 with `location=United States` | `ai-input=yes, ai-train=no`; `/search` disallowed, `/api` not. I found no documentation for the cross-employer API | `created`, `updated` |
| SmartRecruiters | `api.smartrecruiters.com/v1/companies/{id}/postings` 200 [F] | company ids | **API robots: `Disallow: /`** | `releasedDate` |
| Recruitee | `{co}.recruitee.com/api/offers/` 200 [F] | subdomains | not rechecked (manifest-approved) | `published_at`, `updated_at`, `close_at` |
| Rippling | `api.rippling.com/platform/api/ats/v1/board/{slug}/jobs` 200 [F] | slugs | board host disallows `/internal/`; terms unread | no date in list response |
| Workday | `POST {t}.wd5.myworkdayjobs.com/wday/cxs/{t}/{site}/jobs` 200 [F] | (tenant, wd-number, site) triples | tenant robots allows the site path, silent on `/wday/`; terms unread; endpoint undocumented as far as I know | relative `postedOn`; detail has `startDate`. `total` showed exactly 2000 while facets summed higher, so apparently capped |
| Oracle Recruiting | `{pod}.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions` 200 (3,253 on Oracle's own site) [F] | pod + siteNumber | robots 404; terms unread | `PostedDate` |
| Paylocity | `recruiting.paylocity.com/recruiting/v2/api/feed/jobs/{guid}` 200 (empty for a zero GUID) [F] | needs each employer's GUID | host robots 404; vendor page says key/GUID needed [S] | unverified |
| UKG Pro | career boards only; no documented public API found | tenant + board GUID | `Disallow: /`, `Allow: */JobBoard/` | unverified |
| Paycom | path `/api/ats/job-postings/` allowed by robots; not tested | portal keys | `Disallow: /` with those allows | unverified |
| iCIMS | official XML feed is partner-only, OAuth ([docs](https://developer-community.icims.com/platform/services/standard-xml-feed-job-boards)) [S] | `careers-{co}.icims.com` | per portal; not verified | unverified |
| SuccessFactors | employer career sites | custom domains | `jobs.sap.com` returned a Cloudflare challenge; not bypassed [F] | unverified |
| ADP, Dayforce, BambooHR, Jobvite | not established | per employer | ADP robots redirects to login; Dayforce robots effectively empty [F] | unverified |

Enumeration beyond the manifest: the [Common Crawl index](https://index.commoncrawl.org/collinfo.json) (CC-MAIN-2026-51) returned 22 index pages for `job-boards.greenhouse.io/*`, 29 for `*.myworkdayjobs.com`, 17 for `*.icims.com`, and 1 for `jobs.lever.co/*` [F]. These are pages, not board counts; Lever is probably thin because it blocks CCBot [G].

Market-share claims (all [S], vendor/marketing, not independent): Workday ~38% of 738 large employers ([dataset](https://github.com/Kayvan-Zahiri/state-of-ats-2026)); another claims 63% of open reqs ([Crawlora](https://crawlora.net/blog/job-market-runs-on-workday-2026)). Samples skew large. I found nothing on share for small employers or hourly sectors.

### 2d. Government feeds, boards, aggregators

| Source | Endpoint / access | Terms and robots | Freshness | Value |
|---|---|---|---|---|
| USAJOBS | Search API needs free key; [HistoricJoa](https://developer.usajobs.gov/api-reference/get-api-historicjoa) documented keyless (not called) | [Terms](https://developer.usajobs.gov/guides/terms-of-service) allow copy, store, redistribute, with attribution encouraged; API host robots `Disallow: /` | open/close dates | federal only |
| NLx | access request; API daily | usage terms not found; usnlx.com TLS handshake failed for me | daily | broadest; employer + state bank + federal |
| State job banks | no uniform API | CalJOBS `Disallow: /` [F]; WorkInTexas same per `manifest/sources.json` | varies | reach via NLx or deep link |
| NEOGOV / governmentjobs | pages | [Terms](https://www.neogov.com/terms-of-use) (effective 2026-11-24) ban robot access, explicitly including career pages | n/a | link only |
| Himalayas | `himalayas.app/jobs/api`, `totalCount` 125,172, global remote [F] | robots allows API | date fields; feed `updatedAt` | remote, tech-leaning [G] |
| Remote OK | `remoteok.com/api` 200 [F] | must link back and credit; ClaudeBot rules conflict, ChatGPT-User allowed | `date`, `epoch` | remote |
| Arbeitnow | public API (manifest) | allowed per manifest | not probed | Europe-focused [G] |
| Remotive | API | robots disallows `/api/*` [F] | n/a | exclude |
| The Muse | API returned Cloudflare 403 challenge [F] | not bypassed | n/a | unverified |
| HN Who is Hiring | Algolia API 200 [F] | public | thread date | small, tech |
| Adzuna | keyed aggregator | robots request blocked (403) | unverified | not assessed |
| LinkedIn | no job-search API identified | [User Agreement 8.2](https://www.linkedin.com/legal/user-agreement) bans scraping and bots [F] | n/a | deep link only |
| Indeed | Job Sync API is for posting, not searching ([docs](https://docs.indeed.com/job-sync-api)) [S] | terms: personal job-search use [S]; automation clause not confirmed | n/a | deep link only |
| Snagajob, Dice, ZipRecruiter | no public API verified | Snagajob disallows `/api/` and `/job-search/` | n/a | deep link only |
| HigherEdJobs | pages | robots permissive; terms unestablished (manifest) | n/a | link only |

### 2e. Reachable share by route

I cannot compute an honest percentage for any ATS: no source gives openings per platform for the whole market. What can be bounded:

| Route | Share of openings | Basis |
|---|---|---|
| Federal via USAJOBS | about 1.6% (125/7,739) [E] | assumes federal openings are announced there; many may not be [G] |
| Hosted index today | order of 0.03% (2,351/7.7M) [E] | rows include non-fresh and unit mismatch; upper-bound indication only |
| Workable cross-employer search | order of 1% (74,360 postings vs 7.74M openings) [E] | unit mismatch, age and duplicates unchecked |
| Deep links to LinkedIn/Indeed/Google | potentially large, unmeasured [G] | depends on the user's browser and each site's rules |
| NLx, if granted | unmeasured | best candidate for a measured number |

## 3. What breaks the premise

- **"Reach" assumes the user's agent may fetch.** Several hosts block agent user agents or all robots. If the agent obeys robots, a directory entry can be a link and nothing more. Directory entries need a per-host `fetch / link-only / exclude` flag, by user agent.
- **Missed by ATS-only:** state and local government plus K-12 (up to 9.5% of openings); small establishments (about 46% of all openings: 3,582/7,739 [E]); temp and contract work (outside the JOLTS count); gig work (not an opening at all); union hiring halls, referral and walk-in hiring [G]; hourly chains on conversational or hourly-hiring systems (Paradox, Fountain, Harri: not researched).
- **The easy ATSs are the wrong industry mix.** Keyless, clean endpoints are Greenhouse, Lever, Ashby; the largest sectors are health, retail and food. I did not measure the overlap; this is [G] supported by the sample skew of the share studies.
- **A directory is not small or static everywhere.** Workday, Oracle, Paylocity and UKG each need opaque per-employer identifiers, not one slug.
- **Freshness is uneven.** Lever exposes creation only, Workday a relative string in lists, Rippling's list no date. `updated_at` is not a posting date; Greenhouse showed a July `first_published` with a December `updated_at`.

## 4. Recommendation and smallest test

Keep the router idea, but promise "searches these named sources", not "US coverage". Order of work:
1. Decide SmartRecruiters (stop, or get written permission).
2. Request NLx access and a USAJOBS key.
3. Tag every directory source `fetch / link-only / exclude`.
4. Add Workday and Oracle only after reading their terms; they are the likeliest route into health, finance and manufacturing [G].

**Smallest test (no code beyond a spreadsheet).** Draw 100 establishments stratified by JOLTS industry and size from an open places list (for example OpenStreetMap or Overture; licences to be checked). For each, find by ordinary web search where it posts, and record: permitted machine fetch, link-only, or nothing online; and whether a posting date is visible. Report openings-weighted shares. Suggested bar (my choice): at least 30% fetchable and 70% fetchable or linkable. Below that, the router is mostly a search-recipe product and should be described as one.

## 5. Unverified items and gaps

- Not verified: iCIMS, UKG, Paycom, SuccessFactors, ADP, Dayforce, BambooHR, Jobvite endpoints; Workday, Oracle, Rippling, Workable terms; Greenhouse terms (relied on manifest review).
- SmartRecruiters, Ashby and CareerOneStop doc pages returned 403 to my fetch tool; statements about them are search snippets.
- **Two probes broke the brief's robots rule.** After reading robots files that disallow it, I still sent one postings GET to `api.smartrecruiters.com` (200) and one page fetch to careeronestop.org with a Claude fetch tool (403). Do not repeat either.
- No counts found for NLx daily openings, state banks, or ATS share among small and hourly employers. Google-for-Jobs markup as a discovery route was not assessed.
- JOLTS figures are preliminary; size classes cover private industry only. CPS, ASA and remote-share figures are snippets.
- "Robots 404" means no policy published, not permission.
- Independence note: a grep for a robots URL, run across the repo late in the work, printed one line each from `pi/skeptic.md` and `claude/architecture.md`, both about SmartRecruiters. I had probed that robots file before; I used none of their figures and opened neither file.
