# Build contract, version 2

New code only: `src/router/` (Worker), `scripts/router/` (index build), `skills/us-jobs/` (skill), `wrangler.router.toml`.
The existing Worker, tables, ingest and `src/clients/mcp.ts` are not changed or reused.
Numbers marked *measured* come from a full prototype on 1,135,858 real rows (2026-12-29).

## 1. Index build
`scripts/router/build_index.py --out DIR --ledger FILE --summary a|b`. Python with DuckDB and NumPy.
**Input:** Stapply `all.parquet`, `country_iso='US'`, `ats_type <> 'smartrecruiters'`. Order of work: (1) read `posted_at`; a value at exactly
00:00:00 or with no time is date-only and becomes 12:00 UTC that day; (2) drop dates
more than 24 hours after the build, and set any other date still ahead to the build time; (3) update the ledger from **all** these rows, whatever their age;
(4) work out effective dates; (5) publish only those from the last 30 days. A row with no date still updates `last_seen`, keeps any
`first_posted` already recorded, sets `first_seen` if new, and is not published. Town coordinates: US Census 2024 place gazetteer (public domain).

**Groups.** The ledger works per posting URL. For display, postings with the same lower-cased title, employer, location text
and type form one group. The builder writes one row per group and partition: its newest posting (tie: smallest URL), with
`postings` (how many) and up to 3 other links in `also`. Each group has a build-wide number, the same in every partition, so
the Worker can drop a job found in both `CA` and `REMOTE`. All counts and pages are of groups, called jobs below.

**Ledger** (`url_hash, first_seen, first_posted, last_seen`, kept outside the published files). Each successful build
updates `last_seen` for every row present; entries with `last_seen` over 180 days old are dropped. The row's
**effective date** is the earlier of `posted_at` and `first_posted`; it alone drives filtering, sorting and what is shown
as `posted`. If `posted_at` is more than 7 days after it, the row is flagged `redated`. Rows whose effective date is
over 30 days old are left out. A new URL for a similar opening is a new posting; we make no repost claim about it.
History begins at the first build and `meta.json` gives that date.

**Partitions:** 50 states, `DC`, `PR`, `REMOTE`, `UNKNOWN`. In order: state code or name in the location; else a town
name that belongs to one state in at least 90% of 20+ other rows; else, when a workplace (not just "US") is named,
the employer's only state (95% of 20+ rows; flagged `state_inferred`); else `UNKNOWN`. Rows naming 2-6 states go in
each. Rows naming more go in `REMOTE` if remote, else `UNKNOWN`. Remote rows go in `REMOTE` and any named state.
*Measured: 85,756 rows (7.5%) are `UNKNOWN`.* Searches report how many `UNKNOWN` rows exist.

**Files** (little-endian; row numbers are per partition; rows sorted by last word of the title's first part, then
that part, then newest, so similar titles share files). `h(x)` = FNV-1a 32-bit of UTF-8.
- `c/<P>.bin`: `u32 n, u32 np, u32 placeHash[np], f32 latLon[np*2], u32 employer[n], u32 group[n], u16 minute[n], u16 place[n], u8 flags[n]`.
  `minute` counts from build time minus 30 days (0 to 43,200). `place` 0 = none. Flag bits: 0-2 type
  (0 not stated, 1 full, 2 part, 3 contract, 4 temporary, 5 intern), 3 remote, 4 hybrid, 5 date-only, 6 redated, 7 state inferred.
- `w/<P>/<0-15>.bin`, bucket `h(word)%16`: `u32 k, u32 hash[k]` sorted, `u32 offset[k+1], u32 rows[]` ascending. Complete, never
  cut. A hash collision fails the build.
- `r/<P>/<n>.bin`, 200 rows each: `u32 m, u32 offset[m+1]`, then JSON `[title, employer, place, posted, pay, source, url, postings, also]`.
- `e/<P>/<n>.bin`, 100 employers each, same framing: JSON `[name, jobs_link, rows_in_state, summary]`.
- `a/<0-63>.json`: O*NET title (words normalised as below) -> up to 12 titles of the same occupation.
- `meta.json`: build id, build and snapshot times, first ledger date, rows per partition, sources and credits.
**Words:** lower-case `[a-z0-9+#]+` with apostrophes removed; a final `s` is dropped from words over 3 letters not
ending `ss`; `and of the for in at` are ignored. Builder and Worker share one test file of examples.
**Build fails** (old version stays) if: over 18,000 files, any file over 5 MiB, or rows fall over 30% from the last build.
*Measured before grouping: 7,173 files, 328 MB, largest 0.97 MB, 41 seconds.*

**Daily run.** `.github/workflows/router-daily.yml` (public repository, so free). It is checked in with manual start only; the
daily schedule and the Cloudflare token are added by the owner at launch. Commands: `pnpm router:build`, `router:validate`,
`router:deploy`, `router:smoke`. Steps, stopping at the first failure:
1. Download the newest `ledger-<build id>.parquet` from the GitHub release `router-ledger` (URL hashes and dates only). If it
   cannot be fetched, stop. The very first run is started by hand with `--init-ledger`, which creates the release, starts an empty
   ledger, and skips the comparison with the last build; it refuses to run if any ledger file already exists.
2. Build into a new directory and write the new ledger. `first_seen` and `first_posted` only ever keep the earliest value.
   Validate limits, counts and a sample of searches.
3. Upload the new ledger under its build id and read it back. Keep the last 7. The ledger records what the source said, so it is
   right whether or not step 4 works, and the next run always uses the newest one.
4. Deploy the Worker and its files as one version (Cloudflare switches whole versions), then smoke-test the live address; on
   failure run `wrangler rollback`.
A failure at any step leaves or restores the old version. Tests cover: first run, failed upload, and a job seen, then a failed
deploy, then re-dated by the source. `meta.json` shows the index age; If the **source
  snapshot** (not the build) is over 3 days old, every answer says so, even when builds keep succeeding.

## 2. Worker
- `POST /mcp`: MCP Streamable HTTP, stateless, JSON replies, no sign-in. Accepts protocol `2025-03-26`, `2025-06-18`,
  `2025-11-25`; answers an unknown version with the newest. `GET /mcp` is 405.
- `GET /search`, `/employers`, `/recipes`, `/titles`, `/check`: the same operations as JSON. `/`, `/llms.txt`, `/skill.md` explain use.
- The JSON routes take one parameter, `q`: the tool's input object as URL-encoded JSON, checked by the same schema as MCP. Example, decoded:
  `/search?q={"titles":["forklift operator"],"states":["OH"],"near":{"town":"Dayton","state":"OH","miles":25},"type":"full"}`. Same output object as MCP.
- Index files are read through the `ASSETS` binding. No database, accounts, or logging of queries.
- At most 45 reads per call (free plan allows 50): 30 for the index, 15 for row or employer files.
- Every answer has `next_step`, one sentence naming the most useful next call, such as "check the jobs you plan to show with check_jobs".
- Errors: `{error:{code, message, next_step}}`, codes `bad_input`, `split_request`, `index_changed`, `unavailable`.

**Input limits, checked first (`bad_input`):** request body 8 KB; each title, town or word 80 characters; 8 different words per title after
normalising; 24 different title words in all; arrays no longer than section 3 says; unknown fields refused.

**Size rule, checked before any index read except `meta.json` (cached in memory):** let B = distinct buckets of all title and
excluded words. Refuse with `split_request` if `partitions * (1 + B) > 29`, or if the partitions total over 210,000 rows.
`next_step` names the split, for example "search CA alone, then TX and REMOTE". So an accepted search always finishes
its index work, and every page repeats the same bounded work.

## 3. Tools (all read-only)
**`search_jobs`**
In: `titles` (1-6), `states` (1-3 of the partition names), `near?` `{town, state, miles=25, max 100}`, `days?` (1-30, default 14), `type?` (`full`, `part`, `contract`, `temporary`, `intern`),
`type_strict?` (default false), `exclude_title_words?` (up to 6), `max_per_employer?` (1-40, default 3), `limit?` (default 25, max 40), `cursor?`.
Out: `jobs[]` `{title, employer, place, posted, date_only, redated, state_inferred, remote, hybrid, type, pay, source, url, postings, also[]}`,
`matches` (exact total), `matches_by_title`, `type_not_stated`, `held_back[]` `{employer, count}`, `filters_not_applied[]`, `next_step`, `unknown_state_rows`, `next_cursor`, `index_built_at`, `source_snapshot_at`, `not_covered[]`.
- All words of a title must appear in the job title. Titles are combined; a group already seen in an earlier partition is dropped before counting.
- `near` applies to its own state's partition: rows whose town is within the distance. Rows with no recognised town are counted
  in `place_not_matched`. An unknown town returns `bad_input` with the advice to use a larger town. Other partitions are unaffected.
- `type` keeps rows stating that type and rows stating none, whose `type` is `not stated`; `type_not_stated` counts them. `type_strict` drops them.
- `max_per_employer`: later rows of an employer already shown that many times on the page are skipped and counted in `held_back` (10 largest).
  Only the `employer` column is read for this. A page looks through at most 2,000 ordered matches. Employers are per partition, so the cap is too.
- Order: newest effective date, then partition, then row number. Exact to the minute: matches are counted per minute to
  find the page's cut-off, and only those past it are sorted.
- A page stops at `limit`, or before the 16th row file; at least 15 rows are read per page, so paging always advances.
  `cursor` = build id + position in the full ordered list, after the last match looked at. Skipped rows are not shown later; raise the cap to see them. A cursor from another build returns `index_changed`.

**`find_employers`** In: `titles`, `states`, `near?`, `days?`, `limit?` (default 10, max 15). Runs the same matching and size rule. Results are
(employer, partition) pairs, so an employer hiring in CA and TX can appear twice, each with its own state's record. A job in two searched
partitions counts once in each pair. Pairs are ranked by matches (tie: newest match, partition order, employer number); the top `limit`
are read, at most 15 files. Out: `{name, state, matching_jobs, newest_match, rows_in_state, jobs_link, summary}`.
`jobs_link` is the employer's board address worked out from its posting links; when the pattern is not known it is omitted.

**`check_jobs`** In: `urls` (1-8). Out per URL: `{status: open|closed|unknown, reason, checked_at, title?, posted?, closes?, text?}`.
`closes` is Greenhouse `application_deadline` or JobPosting `validThrough` on Ashby and Paylocity; the other sources do not give one. `text` is up to 3,000
characters of the live posting, never stored, and labelled as text from an outside site, not instructions.

**`search_recipes`** In: `titles`, `place?` `{town?, state}` (state gives the state job bank), `remote?`, `days?`, `type?`. Out: `{site, label, url, note}` for LinkedIn, Indeed, Google Jobs, USAJOBS and the
state job bank. Built from templates; nothing is fetched; each says "not checked by us".

**`related_titles`** In: `titles`. Out: O*NET titles from the same occupation, or none. The agent decides which fit.

## 4. Live check
Requests: exact forms below, https, no credentials, port or IP address, 6 seconds, 300 KB, `redirect: manual`. A redirect is
never followed; its target is only read as a signal. robots.txt is obeyed for the host and path requested, cached 24 hours: 4xx
allows, 5xx or timeout gives `unknown`. Status (not text) is cached 30 minutes. At most 8 postings and 8 robots files per call.

**Pacing.** Cloudflare's rate-limit binding, key = requested host, 10 requests per 10 seconds; at most 2 at once per host within a call.
If the host's robots.txt states a `Crawl-delay` (Lever: 1 second), its requests go one at a time with that gap, and it uses a
second limiter of 5 requests per 10 seconds; delays over 2 seconds give `unknown`. The gap is exact within a call and approximate across calls.
The binding counts per Cloudflare location and approximately; that is accepted, since a strict global count needs stored state.
No capacity: `unknown`, reason `busy, try again in a minute`, no waiting. After 429 or 503 the host is paused through the Cache API for
`Retry-After` (10 minutes if absent, 1 hour at most). A second limit, 60 calls a minute per calling address, covers the whole Worker; the
address is used only as the limiter key. Tests use a fake limiter for concurrent calls, refusal and pause.

| Source | Accepted posting address | Request | `open` | `closed` | Date |
|---|---|---|---|---|---|
| Greenhouse | `boards.greenhouse.io` or `job-boards.greenhouse.io` `/{b}/jobs/{id}` | `boards-api.greenhouse.io/v1/boards/{b}/jobs/{id}` | 200, same id | 404 | `first_published`, never `updated_at` |
| Lever | `jobs.lever.co/{b}/{id}` | `api.lever.co/v0/postings/{b}/{id}` | 200, same id | 404 | `createdAt` |
| Ashby | `jobs.ashbyhq.com/{b}/{id}` | same address | 200 with JobPosting data | 404 | `datePosted` |
| Workday | host matches `^[a-z0-9-]+\.wd[0-9]{1,3}\.myworkdayjobs\.com$`; path `/[xx-XX/]{site}/job/{rest}` | same host, `/wday/cxs/{first host label}/{site}/job/{rest}` | 200, `posted` and `canApply` true | 404, or `posted` false | `startDate` |
| Paylocity | `recruiting.paylocity.com/Recruiting/Jobs/Details/{id}` | same address | 200 with JobPosting data | redirect to `/Recruiting/Jobs/JobNotFound` | `datePosted` |

`{b}`, `{site}` match `[A-Za-z0-9_-]{1,100}`; ids match `[A-Za-z0-9-]{1,64}`; `{rest}` has no `..`, `%2f` or query. Anything else, and 401,
403, 429, 5xx, timeouts, challenges or odd bodies, is `unknown` with a plain reason, never `closed`.
**A passed deadline wins over an open page:** if `closes` is in the past, status is `closed`, reason `deadline passed`. A date without a time ends at
23:59 UTC-12 that day; a time without a zone is read as UTC-12. An unreadable date is ignored. The skill then has the agent
open the page itself. LinkedIn, Indeed and SmartRecruiters are never requested.
Other employers' own sites showing a Greenhouse job id are `unknown` in this version.

## 5. Employer summaries
From index rows only, per employer and state; called "recent postings", since they are not live-checked.
**A, counts:** postings by the 5 commonest title endings and 5 commonest towns, newest date, lowest and highest stated pay text.
**B, examples:** the 8 newest titles with town and date. A build contains one of them; everything else is equal.

## 6. Skill
`skills/us-jobs/SKILL.md`: under 250 lines, no scripts, no client-specific tool names; uses MCP, or the JSON links, or if both
fail the agent's own web tools. It never sends a name, age, contact detail, health fact or resume. Order of results: DESIGN.md.
It plans at least two searches: a narrow one (named titles, near) and a wide one (neighbouring titles, wider area), drops any added title that breaks a
must-have, and lists must-haves no filter can check so the agent reads for them in the posting.
The tools return no applicant count, because none of the five checked sources states one. If a page the agent opens itself states one, the
skill puts jobs with a stated count under 25 first in their age group, newest first, then all others, newest first. A missing count is never
treated as low or high.
ChatGPT comes later; the MCP already stays read-only and sign-in free for it.

## 7. Done when
- Tests run offline on a small fixture index and cover: both word-splitters, every flag, paging to the end with no gap or repeat,
  each error code, inputs at and just over every limit, every live-check row above, two Lever links in one call, one employer holding most matches, rows with no
  type, a date-only value days ahead, an undated known row, a passed deadline on
  a live page, a date-only job built before noon, a job present for 200 days then re-dated, an unchanged snapshot rebuilt for 4 days, a re-dated job, an updated old Greenhouse job, and refused addresses.
- `pnpm lint`, `typecheck`, `test`, `eval` pass; the full build meets section 1's limits within 15 minutes.
- CPU: the heaviest accepted searches (largest partitions, most words, longest input) stay under 10 ms in local workerd, first call included. *Prototype in Node: typical
  2-3 ms first call; heaviest three-state 13-15 ms first call and 2.5-6 ms after, which the size rule now refuses.*
  Local CPU is a guide only: measure again on Cloudflare before anything is announced.
- Live check: 10 real open and 5 invented ids per source give the right status, at one request a second.
