# Question A: reusable open-source indexes, slug lists, scrapers and taxonomies

All URLs accessed 2026-12-29. Labels: **[F]** fact read at the source, **[C]** claimed by the publisher and not checked, **[M]** measured by me, **[E]** estimate, **[G]** guess.

## 1. Five most decision-relevant findings

1. **The directory and a full daily index already exist, free.** Stapply's dataset (code: `kalil0321/ats-scrapers`) reports 9,272,712 deduplicated postings, 210,394 employers and 129 sources, snapshot 2026-12-28 14:30 UTC, no key [F]. Its own rights are CC0; code is MIT. **Posting text is explicitly not licensed** ([terms](https://www.stapply.ai/terms#dataset), updated 2026-12-28) [F].
2. **About 4.0M of those rows are US** [E, from a 10% sample]. About 1.3M were posted within 30 days and 0.4M within 7. These are posting rows, not unique openings.
3. **"We only keep a directory" is cheap to adopt but not a differentiator.** `companies.csv` (20 MB) is already `ats,name,slug,url,options`. It has **no industry and no location** [M], which is what a router needs to pick boards. That enrichment is the part we would have to build.
4. **Coverage has holes that matter for the US.** iCIMS is absent from the current snapshot: 2,763 `error` and 791 `server_error` out of 3,661 iCIMS tenants [M]. USAJOBS is listed in the README but has no file in the manifest [M].
5. **Title matching has a clean free base.** O*NET 31.1 (CC BY 4.0) ships 54,295 job titles and 8,188 reported titles mapped to occupation codes [M]. Lightcast is restricted for commercial use and should not be used.

## 2. Evidence

### 2a. Job indexes and datasets

| Source | Licence | Size / updated | US share | Reuse verdict |
|---|---|---|---|---|
| [Stapply dataset](https://data.stapply.ai/llms.txt), [manifest](https://storage.stapply.ai/jobs/v1/manifest.json) | CC0 for Stapply's rights; posting text excluded. EURES, TaiwanJobs, Teaching Vacancies need credit (all non-US) [F] | 9.27M rows; all.parquet 5.19 GB, CSV 36.6 GB; daily [F] | ~43% [E] | **Adopt** facts (title, company, location, date, URL) with courtesy citation. Do not republish descriptions |
| [open-apply-jobs](https://huggingface.co/datasets/edwarddgao/open-apply-jobs) ([code](https://github.com/edwarddgao/openapply)) | MIT for "packaging"; descriptions are employers' copyright, redistributed under claimed "fair use" [F] | ~1.25M jobs in the 2026-12-28 stats file (my sum); 73.8 GB repo storage; daily [F] | Not measured | Cross-check and second source. Do not lean on the fair-use claim |
| [Open Jobs Daily](https://huggingface.co/datasets/Yigit-Karaman/open-jobs-daily) | tagged cc0-1.0 [F] | 24.8 GB; last modified 2026-09-13 [F] | Unknown | Skip: stale |
| [9-ATS tech snapshot](https://huggingface.co/datasets/makenomistakesllc/tech-job-postings-9-ats) | CC BY 4.0 [F] | 59 MB; 2026-09-23 [F] | Unknown | Skip: snapshot, tech only |
| [TheirStack sample](https://huggingface.co/datasets/theirstack/global-job-postings-dataset) | CC BY 4.0; full data is paid [C, search result] | 10k-row sample | n/a | Skip |

### 2b. Employer-to-ATS lists and scrapers

| Source | Licence | Size / last push | Verdict |
|---|---|---|---|
| [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers) | MIT (LICENSE read) | 105 files in `ats-companies/`, 19 MB; 258 stars; 2026-12-28 | **Adopt**. Keep the MIT notice if code or CSVs are copied |
| [Riley-Dorrington/job-board-aggregator](https://github.com/Riley-Dorrington/job-board-aggregator) (formerly Feashliaa) | MIT | Slugs [M]: Greenhouse 8,333; Lever 4,368; Ashby 3,161; Workday 6,785; iCIMS 10,108; BambooHR 11,316. 2026-12-28 | Union into the directory; verify each |
| [edwarddgao/openapply](https://github.com/edwarddgao/openapply) `slugs/` | MIT | Harvested from Common Crawl, includes dead tenants; 2026-12-28 | Method worth copying |
| [7bshiup/ats-career-boards](https://github.com/7bshiup/ats-career-boards) | CC BY 4.0, required attribution line in LICENSE | 488 boards; 2026-12-16 | Too small to matter |
| [datakit457/ats-company-slugs](https://github.com/datakit457/ats-company-slugs) | README says CC0; no LICENSE file | 843 boards; 2026-11-13 | Too small |
| [gilmetdinov/ats-job-boards](https://github.com/gilmetdinov/ats-job-boards) | MIT | 2026-11-26; size not inspected | Low priority |
| [speedyapply/JobSpy](https://github.com/speedyapply/JobSpy) | MIT (code only) | 5,216 stars; 2026-12-28 | **Do not adopt**: its purpose is scraping LinkedIn, Indeed and similar |
| [SimplifyJobs/New-Grad-Positions](https://github.com/SimplifyJobs/New-Grad-Positions) | **No licence detected** | 2026-12-28 | Link only |
| [adgramigna/job-board-scraper](https://github.com/adgramigna/job-board-scraper), [plibither8/jobber](https://github.com/plibither8/jobber) | MIT | 2025-11; 2022-10 | Superseded |
| [remoteintech/remote-jobs](https://github.com/remoteintech/remote-jobs) | Non-standard; not read | 2026-12-25 | Remote tech only |

**Slug rot is large** [F, open-apply [stats 2026-12-28](https://huggingface.co/datasets/edwarddgao/open-apply-jobs/blob/main/stats/date=2026-12-28.json)]: Greenhouse 5,175 OK and 3,120 gone (404); Lever 1,891 OK and 1,775 gone; Ashby 4,288 OK and 1,365 gone. A raw slug count is not coverage.

**Refresh limits show in the same file** [F]: Workday reached 2,298 tenants, with 4,359 `BudgetSpent` errors (their time budget ran out). All 2,269 Rippling tenants returned 403 that day.

### 2c. Coverage inside the Stapply snapshot

Manifest rows for US-relevant sources [F] (global, not US only): Workday 1,122,320; SuccessFactors 489,642; Oracle 414,400; SmartRecruiters 379,316; Phenom 345,662; Greenhouse 216,069; CareerPlug 153,475; Paycom 150,166; Paylocity 141,970; UKG 125,466; Apploi 94,486; ADP 91,649; AppliTrack (schools) 77,925; Ashby 72,583; Lever 64,121; NEOGOV (state/local government) 30,139; EdJoin 14,724.

**US sample** [M]. I read the `ats_type`, `country_iso`, `employment_type` and `posted_at` columns of every 10th row group of `all.parquet` using HTTP range requests (3.2 MB): 57 of 566 groups, 933,888 rows.

| Measure | Result |
|---|---|
| `country_iso = US` | 399,080 (42.7%); 3.5% of all sampled rows have no country |
| US extrapolation [E] | 0.427 x 9,272,712 = ~3.96M |
| Posted within 1 / 7 / 30 days | 1.1% / 10.3% / 32.5% |
| Posted over 365 days ago | 10.3% |
| No posting date | 11.7% |
| Full-time / part-time | 34.7% / 9.1% |
| Contract / temporary / intern | 1.1% / 0.8% / 0.3% |
| **Employment type missing** | **54.2%** |

This is a cluster sample of source-sorted blocks, so allow several points of error. Ages are against the snapshot time and use the source's claimed date; I did not check that postings are still open.

### 2d. Title and skill taxonomies

| Source | Licence | Size / version | Verdict and attribution |
|---|---|---|---|
| [O*NET 31.1](https://www.onetcenter.org/database.html) ([licence](https://www.onetcenter.org/license_db.html)) | CC BY 4.0 | `job_titles.csv` 54,295 rows (4.5 MB); `sample_of_reported_titles.csv` 8,188 rows; skills and software-skills files; Dec 2026 (date from search) | **Adopt.** Credit "O*NET 31.1 Database by the U.S. Department of Labor, Employment and Training Administration (USDOL/ETA)", link CC BY 4.0, mark changes, respect the O*NET trademark notice |
| [O*NET Web Services](https://services.onetcenter.org/help/license) | CC BY 4.0 content | Needs an account | Not needed if files are bundled |
| [ESCO](https://esco.ec.europa.eu/en/about-esco/faq) | Free for any purpose | v1.2.1, 3,039 occupations and 13,939 skills [C, third-party page] | Optional, EU-flavoured. Must show "This service uses the ESCO classification of the European Commission." and mark modifications. [Download](https://esco.ec.europa.eu/en/use-esco/download) is behind a form |
| [TechWolf/JobBERT-v3](https://huggingface.co/TechWolf/JobBERT-v3) (also v2) | MIT [F] | 38k downloads; 2025-07-30 | Only if we ever embed offline. Not needed: the user's agent reasons |
| [Lightcast Open Skills](https://lightcast.io/open-skills/faqs) | Terms depend on licence type; API by contract [F]. Open terms exclude commercial use [C, search summary of legal.lightcast.io] | n/a | **Avoid** |

**Proposed use** [G]: ship a compact title-to-SOC table inside the skill. The agent maps resume to candidate occupations, then pulls adjacent titles from O*NET. No inference cost to us. I did not test match quality.

## 3. What breaks the premise

- **Novelty.** Stapply already publishes the index, the directory, a free agent skill and a paid search and change API (20,000 credits for $20, 1 per job returned) [F]. "Route any agent to jobs" can largely be done by pointing the agent at their files. Our value must be US filtering, freshness verification, resume-to-title routing and ranking.
- **Licences stop at the text.** CC0 covers the compilation, not descriptions. It also cannot override upstream terms: the dataset includes job boards (Built In, Wellfound, SEEK, Remote OK, We Work Remotely) whose terms I did not check [G: several restrict reuse]. Filter to ATS, employer-site and government sources.
- **Client-side querying is not universal.** DuckDB range queries need code execution and outbound network. A chat-only user has neither [G]. The files (Workday parquet alone is 689 MB [F]) are too large for a free-tier Worker to scan per request [E], so a hosted search would still need ingestion.
- **"Fresh within 2 hours" cannot come from any of these.** They are daily. Only a live fetch of the board at question time meets it.
- **Single-maintainer dependency.** The free files sit beside a paid product and can change; the old `jobhive/v1` path is already deprecated [F].
- **Type filters are weak.** With employment type missing on 54% of US rows, part-time and contract routing must come from title and description text.
- **Segments not covered by ATS data** [G]: employers that only post on Indeed or LinkedIn, small local hourly employers, gig work, staffing-only listings, union and trade hiring. I did not measure their size.

## 4. Recommendation and smallest test

**Recommendation.** Do not build a slug list or an index from scratch.
1. Directory: start from Stapply `companies.csv`, union Riley-Dorrington slugs, drop tenants that are not `ok` using `tenant_status.csv` (186,810 ok, 46,321 empty of 239,183 [M]).
2. Add US presence per employer, derived offline from `country_iso` in the job files. Add industry from a public source (not yet identified).
3. Treat the dataset as a **discovery layer**: find candidates there, then the user's agent confirms on the employer's live page before showing it.
4. Bundle O*NET titles in the skill.
5. Keep our own permission manifest as the gate for anything we fetch or host. A third party's CC0 is not an employer permission receipt, and repo rules forbid auto-ingesting pending boards.

**Smallest test (about one day, $0).** Take 10 varied profiles (nurse, warehouse, CDL driver, teacher, software, part-time retail, electrician, accounting contract, remote support, state government). For each, expand titles with O*NET, query the snapshot for US rows from the last 7 days near a location, and open the top 10 URLs. Pass if at least 8 profiles get at least 5 relevant results and at least 90% of opened links are still live. This tests coverage, matching and staleness before any server work.

## 5. Unverified items and gaps

- No liveness check of any posting; `fetched_at` distribution not read.
- US share of open-apply, Riley-Dorrington and the slug lists not measured.
- US employer count in the Stapply directory not measured.
- Overlap between slug lists not computed.
- ATS and job-board terms and robots rules not checked (question B).
- Stapply's own compliance with robots and ATS terms not audited.
- BLS SOC materials not read: bls.gov refused the automated request and I did not retry. CareerOneStop's API page returned a bot challenge.
- ESCO version and counts, and the Lightcast commercial exclusion, rest on secondary or search text.
- Census occupation indexes and NLx (National Labor Exchange) not researched.
- Total US openings not sourced here, so no coverage percentage is claimed.
