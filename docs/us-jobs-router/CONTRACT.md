# Build contract, version 2

The router is separate from the existing Worker, tables, ingest and `src/clients/mcp.ts`, which are not changed or imported. Exact files: section 8.
Numbers marked *measured* come from a full prototype on 1,135,858 real rows (2026-12-29); code and method:
`docs/research/us-jobs-router/prototype/`.

## 1. Index build
`scripts/router/build_index.py --out DIR --ledger FILE --summary a|b`. Python with DuckDB and NumPy.
**Input:** Stapply `all.parquet`, `country_iso='US'`, `ats_type <> 'smartrecruiters'`. Order of work: (1) read `posted_at`; a value at exactly
00:00:00 or with no time is date-only and becomes 12:00 UTC that day; (2) drop dates
more than 24 hours after the build, and set any other **timed** value still ahead to the build time. A date-only value keeps its noon
in the ledger; only the published `minute` is capped at the build time, so today's date-only jobs are searchable at once and later builds use noon; (3) update the ledger from **all** these rows, whatever their age;
(4) work out effective dates; (5) publish only those from the last 30 days. A row with no date still updates `last_seen`, keeps any
`first_posted` already recorded, sets `first_seen` if new, and is published only as "Undated postings" below allows. Town coordinates: US Census 2024 gazetteer files for places and for county subdivisions (public domain).

**Groups.** The ledger works per posting URL. For display, postings with the same lower-cased title, employer, location text
and type form one group. The builder writes one row per group and partition: its newest posting (tie: smallest URL), with
`postings` (how many) and in `also` the links of the next min(3, remaining) postings, newest effective date first, then smallest URL. Each group has a build-wide number, the same in every partition, so
the Worker can drop a job found in both `CA` and `REMOTE`. All counts and pages are of groups, called jobs below.

**Ledger** (Parquet: `url_hash` text, SHA-256 of the source URL's exact UTF-8 bytes in lower-case hex, nothing normalised; `first_seen`, `first_posted`, `last_seen` UTC timestamps to the second; `first_posted_date_only` boolean; `posting_key` text or null, see "Posting facts"; one row per hash, sorted by it, kept outside the published files). Each successful build
updates `last_seen` for every row present (rows repeating a URL are one posting: the one fetched last, a tie going by the source's own fields and never by the posting text, with the earliest `posted_at` any of them states going into the ledger); entries with `last_seen` over 180 days old are dropped. 
**First seen.** The source's `uuid` is a version 7 UUID: its first 48 bits are the time, in milliseconds, at which the posting first entered Stapply's dataset. *Measured 2026-12-31: on every row, and the same for 99.99% of URLs two days apart.* `first_seen` is the earliest of the old ledger's value, this build's time and
that time on any row of the URL (whole seconds). A `uuid` that is not version 7, or gives a time before 2025 or after the build, is ignored. `first_posted` is the earliest date the posting ever claimed, a day with and the same day without a time counting as the one with the time.
**Effective date.** The earlier of `first_posted` and `first_seen`; it alone drives filtering and sorting, and is shown as `date`. Where `first_posted` has no time and names the UTC day of `first_seen`, it stands, since its noon is only a stand-in. `date_basis` is `posted` if the effective date is `first_posted`, else `first_seen`, also when
the two are less than 7 days apart; `posted` always is `first_posted`, or null, and never a first-seen time. `date_only` belongs to `date`. If `posted_at` is more than 7 days after the effective date, the row is flagged `redated`. Rows whose effective date is over 30 days old are left out.
**Undated postings** (no usable `posted_at` now) are published by the same rule, but only if another row of the same employer key and `ats_type` in this source file, of any age, has a `first_seen` more than 7 days before this row's. Otherwise, and with an empty employer, they are left out: when Stapply adds a whole new source, its old jobs must not look new. A new URL for a similar opening is a new posting; that an
earlier one existed is only ever said as "Posting facts" below allows. History begins at the first build and `meta.json` gives that date.

**Posting facts.** Three plain facts per job, to help a person judge whether a posting is a real opening. They are never a mark or a verdict, and never hide, filter, count or
order jobs. A value we do not have is said to be missing, never turned into a good or bad one.
1. *Earlier postings* (`earlier_postings`): how many **earlier posting URLs for the same title, employer and place are gone**. `posting_key` = the first 16 hex digits of the SHA-256 of title, company and location, each
   lower-cased, trimmed and with runs of ASCII white space (space, tab, line feed, vertical tab, form feed, carriage return) joined to one space, separated by line feeds; null if any of the three is empty. Employment type is not part of it. The ledger keeps the key of the URL's newest row. An earlier URL counts for the job's shown
   URL if all of these hold: same key; first seen before it; gone, meaning not in this build's source and last seen over 36 hours ago, so one missed daily collection is not a disappearance; and `first_posted` on an earlier **day**. The last rule keeps out a posting that only
   moved to a new address, which keeps its date; a URL with no known date never counts. Postings still listed are several openings, or copies, at the same time: they are in `postings` and `also` and never count here, even if one is older.
   `earlier_since` = the later of the time keys began (ledger file metadata `keys_began`) and 180 days before the build, since older entries are dropped. The value is **null, "cannot tell"**, if there is no key; if the location is `not stated` below (the same place cannot be shown); if the shown URL never had a date; or if the count is 0 and the
   shown URL was first seen at or before `earlier_since`, because what came before it was never watched. Otherwise a 0 means only "none seen since `earlier_since`". A first build therefore has null everywhere.
   A ledger without `posting_key` still loads: keys are null, `keys_began` is that build's time, and each URL gets its key when next present. URLs already gone have none and are never counted.
2. *Listed places* (`listed_in`): in how many different towns and states this employer has this title (lower-cased, otherwise exact) among the jobs of this build. States: the partitions holding such a job, without `REMOTE`, `UNKNOWN` and inferred ones. Towns: every known town those
   jobs' locations name, several in one state included (`Columbus, OH; Dayton, OH` is two; so is `Conyers / Covington, GA`), one town once whichever of its names is used (same state and coordinates; `The X` is `X`). Inside one section each comma, slash or bracket part is looked at; in a section naming several states a town goes with the
   next state named (`Orlando, FL, Plantation, FL, Memphis, TN`; in `Kansas City, MO` the first part is the town). `New York` beside another town of its section is the state or the borough's city, not one more town. Both are **minimums** ("at least"): a job whose town is not known adds none, and an unusual way of listing places can hide a town. The exception is a county written like a town (`Thousand Oaks, Ventura, CA`), which is counted if a town has that name; an empty employer gives 0 and 0. It is a fact, not an accusation: chains do hire for one title in many towns.
3. *Details* (`details`): whether the posting gives `pay`, `location` and `duties`, each `stated`, `not stated` or `not checked`. **`not checked` means we could not tell** and never becomes `not stated`. They are those of the job's shown URL. The posting text (`description`) is read during the build only for this and is
   never written to the index or ledger. Pay is only looked for, never read as a number or compared.
   | | `stated` | `not stated` | otherwise `not checked`, such as |
   |---|---|---|---|
   | pay | `salary_summary` is filled or `salary_min` is above 0; or the text matches the pay pattern in `fields.py`: an amount of dollars per hour, one of five digits or more (or with `k`) per year, one within 40 characters after a word for pay, or `Pay: 15.50 hourly`. The common ways to write a bonus, shift differential, meal, uniform or tuition amount are taken out first | the text has 200 characters or more and nothing of a deliberately broad list (`PAY_MENTIONED` in `fields.py`): no word of the pay family (pay, wage, salary, compensation, commission, bonus, rate, earn, stipend, tips, incentive, hourly and so on), no currency sign or word, no number shaped like money (`20.50`, `50,000`, `50k`, `800 a week`, `1500 weekly`), and no word that the rest is attached; **and** the source fills one of the two pay fields for at least 5% of 20 or more rows of that job system, so a separate pay field would have been seen | "competitive pay", "sign-on bonus", "65% of billings"; a job system whose pay field the source does not collect; no text |
   | location | the location text names a state, or a town that gives the state; or the job is remote | the text is there but only says no place (the word list under Partitions, such as `US` or `Multiple Locations`) | empty; a place we do not know, such as `Store 114` |
   | duties | the text has a duties heading or phrase, from the fixed lists in `fields.py` (such as "Responsibilities", "Job Summary", "you will provide"); in small letters a heading counts only on a line of its own or before a colon, since legal texts say "the essential functions of the job" | the text is there but blank, or every word of it is also in the title, employer or location | any other text; no text |

   **These are text patterns, not a reading of the posting.** `not stated` is kept narrow, so that a wrong one is hard to reach; most postings that leave something out are therefore `not checked`. `stated` can be wrong, mostly when an amount is a bonus or a benefit.
   *Measured 2026-12-30 by reading real postings: pay `stated` from the text, 100 at random, none wrong; 1 of 100 in the version before; 2 of 100 among those only the present, wider pattern finds (a monthly bonus, a "$0.00"). So expect about one in a hundred; pay `not stated`, 100 at random, none wrong; duties `not stated`, all 118 distinct rows, none wrong.*
   So `pay` can be `stated` while the job's pay text is null: the posting gives pay, the index does not have it. *Measured 2026-12-29: 99% of US rows have posting text.*

**Partitions:** 50 states, `DC`, `PR`, `REMOTE`, `UNKNOWN`. In order: state code or name in the location; else a town
name that belongs to one state in at least 90% of 20+ other rows; else, when a workplace is named (some word other than `us`, `usa`, `united`, `states`, `of`, `america`, `remote`, `hybrid`, `onsite`, and the words of "no place given": `any`, `anywhere`, `nationwide`, `only`, `location`, `locations`, `multiple`, `various`, `other`, `unknown`, `none`, `not`, `specified`, `to`, `be`, `determined`, `tbd`, `na`, `n`, `a`),
the employer's only state (95% of 20+ rows; flagged `state_inferred`); else `UNKNOWN`. Rows naming 2-6 states go in
each. Rows naming more go in `REMOTE` if remote, else `UNKNOWN`. Remote rows go in `REMOTE` and any named state; they never get the employer's inferred state.
*Measured: 85,756 rows (7.5%) are `UNKNOWN`.* Searches report how many `UNKNOWN` rows exist.

**Field rules.** Values are compared in lower case; anything not listed counts as not stated. No other field or model is used, except `description` and `salary_min` for the posting facts above.
| Index field | From | Rule |
|---|---|---|
| type | `employment_type` | `FULL_TIME` full, `PART_TIME` part, `CONTRACT` or `CONTRACTOR` contract, `TEMPORARY` temporary, `INTERN` intern; else not stated |
| remote | `is_remote`, `workplace_type`, location, title | `workplace_type` `onsite` or `hybrid`: not remote. Else remote if it is `remote` or `onsite_or_remote`, or `is_remote` is true, or the whole word "remote" is in the location or title without "not", "non" or "no" just before it (only spaces and hyphens or dashes of any kind between) |
| hybrid | `workplace_type`, location, title | `workplace_type` is `hybrid`; or it is empty and the whole word "hybrid" is in the location or title |
| state | location | A two-letter state code in capitals standing alone after a comma, hyphen, space, bracket or vertical bar, or at the start; `D.C.` counts as `DC`. If none, full state names: those that are a whole part of the location (split on commas, semicolons, slashes, vertical bars, brackets and hyphens), else any whole-word one, so `Kansas City, Missouri` is MO only. "New York" and "Washington" as a town beside another state count as the town; if they are the only two states named, both count as states |
| town | location | Split on commas, semicolons, slashes, vertical bars and brackets; the first whole part that is a known town in that state. Only if none is, split the parts on hyphens and try again. So `Winston-Salem, NC` is Winston-Salem and `Boston-MA` is Boston; one town per partition; else none. A part that is only a full state name is not a town (`Ohio` is not Ohio township), unless its state is also named by another part (`New York, NY`); a bare `New York` means the city |
| pay | `salary_summary` | Text as given, first 60 characters; else empty |
| employer | `company` | Employer key = trimmed, lower-case, repeated spaces joined. Rows with the same key share an employer; the name shown is its commonest spelling (tie: smallest by code point) |
**Several places in one location.** First split the location into sections at `;` and `|`. The state and town rules above are applied inside each section on its own, so `San Francisco, California; New York, New York` is CA and NY, and `McLean, VA | New York, NY` has McLean only in VA. The row's states are
those of all sections. The town for a partition comes from the first section that names that state and has a known town in it; if none has, from the first section naming no state at all whose town is known there (`Dayton; OH`); else none.
**Details found on real data** (2026-12-29), applied inside each section:
- *Country words.* `US`, `USA`, `United States` and `United States of America` are removed from the start and end of each part before anything is compared (`Seattle, Washington United States`).
- *Clean-up.* If no part is a known town, remove from each part a five-digit ZIP code (with or without `+4`) at each end, then the state's own code or full name at each end, then again a ZIP code at each end, and try again after each step. Parts are taken in order, each through all its steps, and the first town found wins (`Cincinnati OH, Dayton 45402` is Cincinnati): `Atlanta GA`, `Pittsburgh PA, 15212`, `VA Chantilly`, `New York New York`.
- *Full names inside a longer part* (`Offices in Texas`) name a state only if no section names one by code or as a whole part, and `Washington` never does this way (`Washington University`). So `Kansas City | MO` is MO only.
- *`NE`* names Nebraska only as a whole part, before a ZIP code, or when no other state is named anywhere in the location: `100 NE Main St | Lees Summit | MO` is MO only.
- *Sections naming no state* beside others that do: each gets the state its town name belongs to by the 90% rule below, if any (`San Francisco; New York, NY` is CA and NY). That state then counts as named by the section.

**Known towns** come from four lists, in this order, all driven by `scripts/router/town-names.json` (already written; complete for version 1):
1. Census places. 2. Census county subdivisions, only those ending in one of `subdivision_designations`. 3. `extra_towns` (New York boroughs). 4. The names of lists 1 and 2 again with their designation kept (`Hamilton Township`). Inside each list, larger `ALAND` first, then `GEOID`. The first to claim a town key in a state keeps it.

Census `NAME` to town keys: remove a final ` (balance)`; remove **one** trailing designation, the longest in the list that fits; if the rest contains `(X)`, make two names, one without the bracket and one from `X`; if the designation was `city` and the rest ends in
` Town`, also add it without ` Town` (Weymouth); then normalise; then add the `aliases` listed for that state and key. **Normalise,** used for Census names, job locations and `near.town` alike: remove accents, lower-case, delete `.`, `'` and `’`, turn every other run of
characters outside a-z and 0-9 into one space, trim, then whole words `saint` to `st`, `fort` to `ft`, `mount` to `mt`. Job locations and searches never have a designation removed.
`towns.json` pins at least 30 cases, among them Lake in the Hills IL, Union and Union City NJ, Winston-Salem NC, Boise ID, Nashville TN, Honolulu HI, Coeur d'Alene ID, Saint/St. Louis MO, Carson City NV, Ventura CA and The Bronx NY.
*Measured on 690,265 real rows with a state code: a town is recognised for 94.8%; most of the rest name a county or a street address.*
The two state guesses above learn only from rows whose own location names exactly one state, never from rows already guessed. Votes are counted over the rows of step 5
(published, last 30 days by effective date), one vote per posting URL, before grouping. The counts are fixed before any guess is made, so order does not matter. A fixture has an employer whose old
rows say CA and recent rows say TX: the guess is TX. `tests/fixtures/router/fields.json` holds at least 60 real location, title and field
combinations with expected results, checked by hand, including every row of this table.

**Files** (little-endian; row numbers are per partition; rows sorted by title key, then full key,
then newest, then smallest URL, so similar titles share files). `h(x)` = FNV-1a 32-bit of UTF-8; `g(x)` = `h` of the same text reversed
by code point. Words and towns are matched on **both**, so a searched word that is not in the build cannot pick up another word's jobs (`costarring` and `liquid` share `h` but not `g`; a test checks results and counts for that pair).
- `c/<P>.bin`: `u32 n, u32 np, u32 placeHash[np], u32 placeCheck[np], f32 latLon[np*2], u32 employer[n], u32 group[n], u16 minute[n], u16 place[n], u8 flags[n]`.
  `minute` counts from build time minus 30 days (0 to 43,200). The place table holds **every** known town of the
  state, with or without jobs; `place` is 1 + its position, 0 = none. Flag bits: 0-2 type
  (0 not stated, 1 full, 2 part, 3 contract, 4 temporary, 5 intern), 3 remote, 4 hybrid, 5 date-only, 6 redated, 7 state inferred.
- `w/<P>/<0-15>.bin`, bucket `h(word)%16`: `u32 k, u32 hash[k]` sorted, `u32 check[k], u32 offset[k+1], u32 rows[]` ascending. Complete, never
  cut. Words with the same `h` are kept as
  neighbouring entries in order of `g`, and the reader checks each of them; only two words sharing both `h` and `g` fail the build.
- `r/<P>/<n>.bin`, 200 rows each: `u32 m, u32 offset[m+1]`, then JSON `[title, employer, place, date, pay, source, url, postings, also, earlier, towns, states, pay seen, location seen, duties seen, own date]`;
  `date` is the effective date; `own date` is 0 if that is the employer's, else the date the employer gives (`first_posted`) or null. `earlier` is a count or null, and the three before the last are 0 not checked, 1 stated, 2 not stated. No file or request is added for the posting facts, and a search reads them only for the jobs it returns.
- `e/<n>.bin`, 100 employers each by build-wide employer number, same framing: JSON `{name, jobs_link, partitions: {<P>: [rows, summary]}}`.
- `a/<0-63>.json`, one JSON object, keys written as plain unescaped text, bucket `h(key)%64`, key = the title's normalised words in order joined by spaces: up to 12 related titles. Rule, over O*NET 31.1 occupation names and
  alternate titles: take every occupation listing a title with that key; pool their other titles; drop those whose word set contains all words of the
  key (a search already finds them) and those with no match in this build; order by matches in this build, all US, most first, then A to Z; keep one per word set, then 12.
- `meta.json`: `{build_id (UTC time `YYYYMMDDTHHMMSS`, a hyphen, and the first 12 hex digits of the SHA-256 over all other published files' paths and hashes in path order), built_at, source_snapshot_at (newest fetched_at), ledger_began, earlier_since, rows (total), partitions: {<P>: rows}, summary: a|b, sources[]}`.
**Title key,** used for row order and summary A. Lower-case the title and split it at any of `, ( | / :`, at en and em dashes, and at a hyphen that has a space on either side (`Part-Time Cashier` stays whole). The **first part** is the first piece that has a word after normalising; with none, the key is empty. Key = its last word; full key = its
words in order. `Warehouse Associate - Nights` gives `associate`, `warehouse associate`; `(Remote) Data Analyst` has first part `remote) data analyst`, so `analyst`, `remote data analyst`; `Part-Time Cashier` gives `cashier`, `part time cashier`. `words.json` pins at least ten such cases.
**Numbers.** Employers are numbered from 0 in code-point order of employer key; groups from 0 in code-point order of (title, employer, location text, type), all lower-cased. Partitions have one fixed order everywhere: state codes A to Z including DC and PR, then
`REMOTE`, then `UNKNOWN`. A test shuffles the source rows and gets byte-identical files.
**Words:** lower-case `[a-z0-9+#]+` with apostrophes (`'` and `’`) removed; a final `s` is dropped from words over 3 letters not
ending `ss`; then `and of the for in at` are ignored. Builder and Worker share one test file of examples.
**Build fails** (old version stays) if: over 18,000 files, any file over 5 MiB, or `rows` (jobs, counted once in each partition that holds them) falls over 30% below the
**deployed** build. That count is in `deployed.json` (daily run, below), passed as `--baseline FILE`. A build that was never deployed is never a baseline.
*Measured before grouping: 7,173 files, 328 MB, largest 0.97 MB, 41 seconds.*

**Daily run.** One at a time: every run, by hand or scheduled, goes through this workflow, whose `concurrency` group `router-publish` covers all steps with
`cancel-in-progress: false`. `.github/workflows/router-daily.yml` (public repository, so free). It is checked in with manual start only; the
daily schedule and the Cloudflare token are added by the owner at launch. Commands: `pnpm router:fetch`, `router:build`, `router:validate`,
`router:deploy`, `router:smoke`. Steps, stopping at the first failure:
1. List the files of the GitHub release `router-ledger`. If GitHub answers that the release does not exist: only a run started by hand with `--init-ledger` goes on, creates it (`createRelease`) and treats the list as
   empty; any other run stops. Any other listing failure stops every run. Download the newest `ledger-<build id>.parquet` (URL hashes, dates and hashed posting keys only) and `deployed.json` (`{build_id, rows}`).
   A listed file that fails to download stops the run. **No ledger listed:** stop, unless the run was started by hand with `--init-ledger`, which begins an empty one. **Ledger but no `deployed.json`:** nothing
   has ever been deployed successfully, so the run goes on without the row comparison. That covers a first deploy that failed and is run again.
2. `pnpm router:fetch` into an empty `dist-router/input/`: Stapply's file is always downloaded anew; the gazetteers and O*NET, pinned by address and SHA-256 in `fetch.py`, may come from the
   workflow cache. Files are written under a temporary name and renamed when complete, and `input.json` (addresses, sizes, hashes, times) is written last. Any failure stops the run; `router:build` refuses to start without `input.json`.
3. Build into a new directory and write the new ledger. `first_seen` and `first_posted` only ever keep the earliest value.
   Validate limits, counts and a sample of searches.
4. Upload the new ledger under its build id and read it back. Keep the last 7. The ledger records what the source said, so it is
   right whether or not step 5 works, and the next run always uses the newest one.
5. Deploy the Worker and its files as one version (Cloudflare switches whole versions), then smoke-test the live address; on
   failure run `wrangler rollback` (on a first deploy there is nothing to roll back to; the run just fails). After a good smoke test, replace `deployed.json`.
The order above lives in `scripts/router/publish.mjs`; the workflow file only sets up tools and calls it. It takes its outside actions as functions (`listRelease`, `createRelease`, `download`, `fetchInputs`, `build`, `validate`, `upload`, `deploy`, `smoke`, `rollback`),
so `tests/router-publish.test.ts` runs it offline with in-memory ones and checks the calls made and what is left behind for: a first run with and without `--init-ledger`, with the release missing and with it empty; a failed list, download, fetch, build, validation, upload,
deploy and smoke test; a first deploy that fails and is run again; and a job seen, then a failed deploy, then re-dated by the source, which must keep its first date and be marked `redated`.
A failure at any step leaves or restores the old version, and `deployed.json` changes only after a good smoke test. `meta.json` shows the index age. If the **source
  snapshot** (not the build) is over 3 days old, every answer says so, even when builds keep succeeding.

## 2. Worker
- `POST /mcp`: MCP Streamable HTTP, stateless, JSON replies, no sign-in. Accepts protocol `2025-03-26`, `2025-06-18`,
  `2025-11-25`; answers an unknown version with the newest. `GET /mcp` is 405.
- `GET /search`, `/employers`, `/recipes`, `/titles`, `/check`: the same operations as JSON. `/`, `/llms.txt`, `/skill.md` explain use.
- The JSON routes take one parameter, `q`: the tool's input object as URL-encoded JSON, checked by the same schema as MCP. Example, decoded:
  `/search?q={"titles":["forklift operator"],"states":["OH"],"near":{"town":"Dayton","state":"OH","miles":25},"type":"full"}`. Same output object as MCP.
- `run_worker_first` lists only `/mcp`, `/search`, `/employers`, `/recipes`, `/titles`, `/check`; everything else is served as a static file.
- Index files are read through the `ASSETS` binding. No database, accounts, or logging of queries.
- At most 46 requests of any kind per call (the free plan allows 50): 29 index files, `meta.json`, 15 row or employer files, 1 limiter call.
- Every answer has `next_step`, one sentence naming the most useful next call, such as "check the jobs you plan to show with check_jobs".
- Errors: `{error:{code, message, next_step}}`, codes `bad_input`, `split_request`, `index_changed`, `unavailable`.

**Input limits, checked first (`bad_input`):** request body 8 KB; each title, town or word 80 characters; 8 different words per title after
normalising; 24 different title words in all; every title must keep at least one word after normalising (`the` or `---` is refused, even beside valid ones); every excluded entry must become exactly one word (`senior engineer` and `the` are refused, `Managers` becomes `manager`); arrays no longer than section 3 says; unknown fields refused.

**Size rule, checked before any index read except `meta.json` (cached in memory):** let B = distinct buckets of all title and
excluded words. Refuse with `split_request` if `partitions * (1 + B) > 29`, or if the partitions total over 210,000 rows.
`next_step` names the split, for example "search CA alone, then TX and REMOTE". So an accepted search always finishes
its index work, and every page repeats the same bounded work.

## 3. Tools (all read-only)
**`search_jobs`**
In: `titles` (1-6), `states` (1-3 of the partition names), `near?` `{town, state, miles=25, max 100}`, `days?` (1-30, default 14), `type?` (`full`, `part`, `contract`, `temporary`, `intern`),
`type_strict?` (default false), `exclude_title_words?` (up to 6), `max_per_employer?` (1-40, default 3), `limit?` (default 25, max 40), `cursor?`.
Out: `SearchResult` (section 9).
- `exclude_title_words`: a job is left out if its normalised title contains **any** excluded word, even one that is also in a searched title. Tests: a plural, a two-word entry, two entries, and a word both searched and excluded.
- `days` counts back from the moment of the request (`clock.now()`; the local server alone accepts `ROUTER_FIXED_NOW` for tests and benchmarks, and the deployed configuration never sets it), not the build: a job qualifies if `effective date >= now - days*24h`, to the minute, inclusive. In stored units: `minute >= ceil((now - days*24h - (built_at - 30 days)) / 1 min)`.
  The cursor carries this cut-off, so later pages use the first page's.
- All words of a title must appear in the job title. Titles are combined; a group already seen in an earlier partition is dropped before counting.
- `near` applies to its own state's partition (which must be in `states`): rows whose town is within `miles`, inclusive, by the haversine formula with radius 3,958.8 miles. Rows with no recognised town are left out and
  counted in `counts.town_unknown`. An unknown town returns `bad_input` with the advice to use a larger town. Other partitions are unaffected.
- `type` keeps rows stating that type and rows stating none, whose `type` is `not stated`; `counts.type_not_stated` counts them. `type_strict` drops them.
- `max_per_employer`: later rows of an employer already shown that many times on the page are skipped and counted in `held_back` (10 largest, this page only).
  Only the `employer` column is read for this. A page looks through at most 2,000 ordered matches. Employer numbers are build-wide, so the cap covers the whole page.
- Order: newest effective date, then partition, then row number. Exact to the minute: matches are counted per minute to
  find the page's cut-off, and only those past it are sorted.
- A page stops at `limit`, before the 16th row file, or after 2,000 matches looked at. It always looks at one or more, so the cursor always advances.
  `cursor` = build id + cut-off minute + position in the full ordered list, after the last match looked at. Skipped rows are not shown later; raise the cap to see them. A cursor from another build returns `index_changed`; a test makes two different indexes in the same second and refuses the first one's cursor.

**`find_employers`** In: `titles`, `states`, `near?`, `days?`, `limit?` (default 10, max 15). Runs the same matching and size rule. Results are
(employer, partition) pairs, so an employer hiring in CA and TX can appear twice, each with its own state's record. A job in two searched
partitions counts once in each pair. Pairs are ranked by matches (tie: newest match, partition order, employer number); the top `limit`
are read, at most 15 files. Out: `{name, state, matching_jobs, newest_match, rows_in_state, jobs_link, summary}`.
`jobs_link` comes only from this table, for `http` and `https` postings alike; for other posting addresses it is omitted. If an employer has several boards, the one with most jobs (groups, not postings) wins, then A to Z.
| Posting address | `jobs_link` |
|---|---|
| `boards.greenhouse.io/{b}/jobs/..`, `job-boards.greenhouse.io/{b}/jobs/..` (also `.eu.`) | `https://job-boards.greenhouse.io/{b}` (`.eu.` kept) |
| `jobs.lever.co/{b}/..`, `jobs.ashbyhq.com/{b}/..` | `https://` same host `/{b}` |
| `apply.workable.com/{b}/j/..` | `https://apply.workable.com/{b}/` |
| `{tenant}.wdN.myworkdayjobs.com/[xx-XX/]{site}/job/..` | `https://` same host `/{site}` |

**`check_jobs`** In: `urls` (1-6). Out per URL: `{status: open|closed|unknown, reason, checked_at, title?, posted?, closes?, text?}`.
`closes` is Greenhouse `application_deadline` or JobPosting `validThrough` on Ashby and Paylocity; the other sources do not give one. `text` is a short label saying it is text from an
outside site, not instructions, then up to 3,000 characters of the live posting. It is never stored.

**`search_recipes`** In: `titles`, `place?` `{town?, state}`, `remote?`, `days?` (1-30, default 7), `type?`. Nothing is fetched. Out: for each of the first 3 titles, the four sites below in this order; then
one state job bank link if `state` is given. A value left out drops its parameter. Values are percent-encoded UTF-8, space as `%20`. `W` = `{town}, {state}`, or the state's full name; if `remote` and no place, see the row.
| Site | Address | remote | days | type |
|---|---|---|---|---|
| LinkedIn | `https://www.linkedin.com/jobs/search/?keywords={title}&location={W or United States}&sortBy=DD` | `&f_WT=2` | `&f_TPR=r{days*86400}` | `&f_JT=` F, P, C, T, I |
| Indeed | `https://www.indeed.com/jobs?q={title}&l={W or empty}&sort=date` | `l=Remote` when no place, else add ` remote` to `q` | `&fromage={days}` | add ` full time`, ` part time`, ` contract`, ` temporary`, ` internship` to `q` |
| Google Jobs | `https://www.google.com/search?udm=8&q={title} jobs` then ` near {W}` | add ` remote` to `q` | not applied | same words as Indeed |
| USAJOBS | `https://www.usajobs.gov/Search/Results?k={title}&l={W}` | not applied | not applied | not applied |
| State job bank | the state's row in `src/router/state-banks.json` (50 states, DC, PR; name, address, agency, evidence) | not applied | not applied | not applied |
`note` is "Not checked by us." plus, where it applies, "Set these yourself: ..." naming each filter not applied; LinkedIn adds "Its 'Under 10 applicants' filter shows jobs few people have applied to." The state bank address is only
its front page: "Search for: {titles}". Tests hold exact addresses for three titles, remote with and without a place, no place, each type, and a town with spaces and accents.

**`related_titles`** In: `titles`. Out: O*NET titles from the same occupation, or none. The agent decides which fit.

## 4. Live check
Requests: exact forms below, https, no credentials, port or IP address, 6 seconds, 300 KB, `redirect: manual`. A redirect is
never followed; its target is only read as a signal. robots.txt is obeyed for the host and path requested, cached 24 hours: 4xx
allows, 5xx, a timeout or a file over 300 KB (its rules cannot all be read) gives `unknown`. Status, reason, title, `posted`, `closes` and `checked_at` (not text) are cached 30 minutes. That holds for every answer the site gave, `unknown` ones such as redirects,
401, 403 and odd bodies included; only 429, 5xx, timeouts and postings that were not requested are not cached. `checked_at` is
always when the posting itself was requested, so a cached answer shows the older time, and is `null` when it was not requested (address not supported, robots rule, host busy, too many for one host, long crawl delay);
on every cache hit the deadline rule below is applied again with the current time. A redirect is
an ordinary answer here, so nothing is fetched twice.

**Identity.** User-Agent `us-jobs-router/1 (+<site address>)` on robots and posting requests alike. robots.txt follows RFC 9309: the group naming `us-jobs-router`, else
`*`; longest matching rule wins, allow wins a tie; `Crawl-delay` is read from the same group only.

**Budget for the largest call,** 6 URLs on 6 hosts, each counted against Cloudflare's shared 50: status cache 6 reads and 6 writes; one host entry
(robots rules and pause together) 6 reads and 6 writes; 6 robots and 6 posting requests; 7 limiter calls (6 hosts, 1 caller): 43. A test counts them all and fails over 45. Caches
are an in-memory map (500 entries) and the Cache API; on addresses where the Cache API does nothing, results stay correct and only more requests are made.

**Pacing.** One rate-limit binding, key = requested host, 2 per 10 seconds, charged **once per host per call** with the plain `limit({ key })`, before anything is fetched. One charge covers at most 4 requests to that
host: its robots.txt and 3 postings. So a host gets at most 8 requests per 10 seconds. Further URLs of the same host in the same call are `unknown`, reason `send again in a separate call`. A refused charge makes all that
host's postings `unknown`, reason `busy, try again in a minute`, no waiting. Within a call, requests to one host go one at a time.
`api.lever.co` states a `Crawl-delay` of 1 second, so it has its own stricter binding: 1 charge per 10 seconds, at least 1 second between the end of one request and the start of the next, and the whole
batch must **end** by 8.5 seconds after the charge: each request's time limit is the smaller of 6 seconds and what is left, a request still running then is aborted, and none starts with under 1 second left. Aborted and unstarted ones are `unknown`, `busy, try again in a minute`. So with a correct
count, one call's Lever requests are over at least 1 second before the next call's begin. Tests use a fake clock with a slow robots.txt and slow postings, and two calls 10 seconds apart. Any **other** host whose robots.txt states a `Crawl-delay` gives `unknown`, reason `site asks for slow access; open the link yourself`. Tests run two calls at once against Lever. The binding counts per Cloudflare location and approximately; that is accepted,
since a strict global count needs stored state. After 429 or 503 the host is paused in its host entry for `Retry-After` (10 minutes if absent, 1 hour at most).
A second binding, 30 calls a minute per calling address, covers the whole Worker and is charged once per call; the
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
JobPosting data is read only from ordinary script elements of the page; inside SVG or MathML it is not, which gives `unknown`. Script elements are found by reading the page's tags, comments, declarations and raw-text elements in order, as the HTML standard's tokenizer does (a DOCTYPE ends at its first `>`, even inside quotes), with only `template`, `svg` and `math` tracked as surroundings. Building the page's tree is outside version 1: only Ashby's and Paylocity's own pages are read this way, so a tag that a browser would drop or move because of where it stands (inside a `frameset`, `select` or `table`, or in broken nesting) may be read differently, and so may a script type written with named character references other than the common ones in the code. A live date of exactly midnight UTC, or midnight without a zone, is date-only as in section 1; midnight
in any other zone is a real time and is converted to UTC.
**Dates that disagree:** the skill shows the earlier of the indexed `date` and the live `posted`, and sorts and filters by it. If that makes the job older than
the person asked for, it is left out. A live date later than the indexed one changes nothing.
**A passed deadline wins over an open page:** if `closes` is in the past, status is `closed`, reason `deadline passed`. A date without a time ends at
23:59 UTC-12 that day; a time without a zone is read as UTC-12. An unreadable date is ignored, and so is any year before 2000 (`0001-01-01` and `1970-01-01` are blanks that some systems write, not deadlines). The skill then has the agent
open the page itself. LinkedIn, Indeed and SmartRecruiters are never requested.
Other employers' own sites showing a Greenhouse job id are `unknown` in this version.

## 5. Employer summaries
From index rows only, per employer and state; called "recent postings", since they are not live-checked.
**A, counts:** number of jobs (groups, not underlying postings) for the 5 commonest full keys and the 5 commonest towns (ties A to Z; empty keys and unknown towns are
left out), newest date, and the 2 commonest pay texts exactly
as given (tie: A to Z), or "no pay in our index", because the posting itself may give it. Pay is never parsed or compared.
**B, examples:** the first 8 jobs (groups) by effective date, newest first, then group number, smallest first: title, town, date. A test has 10 jobs with one date. A build contains one of them; everything else is equal.

## 6. Skill
`skills/us-jobs/SKILL.md`: under 250 lines, no scripts, no client-specific tool names; uses MCP, or the JSON links, or if both
fail the agent's own web tools. It never sends a name, age, contact detail, health fact or resume. Order of results: DESIGN.md.
It plans at least two searches: a narrow one (named titles, near) and a wide one (neighbouring titles, wider area), drops any added title that breaks a
must-have, and lists must-haves no filter can check so the agent reads for them in the posting.
The tools return no applicant count, because none of the five checked sources states one. If a page the agent opens itself states one, the
skill puts jobs with a stated count under 25 first in their age group, newest first, then all others, newest first. A missing count is never
treated as low or high.
ChatGPT comes later; the MCP already stays read-only and sign-in free for it.

Posting facts are shown as short facts, only when they say something: an earlier posting that is gone, with the date we began watching; a title listed in many places; details that are `not stated`. The skill never calls a job fake, never says "not reposted", says "could not tell" for null and
`not checked` if asked, and lets the live posting, once read, replace `details`. They do not change which jobs are shown or their order.

## 7. Done when
- Tests run offline on a small fixture index and cover: both word-splitters, every flag, paging to the end with no gap or repeat when the cap is 40 and no employer exceeds it, exactly the stated skips when the cap is 3,
  
  each error code, inputs at and just over every limit, every live-check row above, two Lever links in one call, one employer holding most matches, rows with no
  type, a date-only value days ahead, an undated known row, an undated row of an employer read for over 7 days and of a new one, a posting first seen before its date, a job that passes the `days` limit between two requests, a deadline that passes while cached, a passed deadline on
  a live page, a date-only job built at 08:00 (searchable that day, ledger says 12:00, and still found 14 days later at 10:00 with `days: 14` in a build made that later day), a job present for 200 days then re-dated, an unchanged snapshot rebuilt for 4 days, a re-dated job, an updated old Greenhouse job, and refused addresses;
  for the posting facts: a new URL after a gap, a new URL while the old one is still listed, a posting that only moved address, one missed collection, a ledger without keys, no history yet, history older than 180 days, one title in many towns and in several states, and each detail stated, not stated and not checked.
- `pnpm lint`, `typecheck`, `test`, `eval` pass; the full build meets section 1's limits within 15 minutes.
- CPU, in local workerd with the real index: every search after a Worker's first stays under 10 ms, and a Worker's first search is made as cheap as the warm-up below allows. *Measured 2026-12-29, 33 kinds of search: later calls 0 to 4 ms (8 of 990 over 10 ms); first calls 5 to 11 ms at the median for ordinary
  searches and 11 to 17 ms for the heaviest; 33% of first calls over 10 ms without a warm-up and 18% with one.* Cloudflare's free plan allows 10 ms a request, tolerates a Worker that "infrequently" goes over, and stops one that does so consistently. It gives no numbers, so local CPU is a guide only: first and later calls are measured again on
  Cloudflare before anything is announced, and if errors 1102 show up there, the 210,000-row limit is lowered.
- Warm-up: when the Worker's module loads, it runs one tiny `search_jobs` over a few made-up rows built into the code, with a place, a job type and an excluded word, so that the code is compiled before the first person's search. It reads no file, makes no request, uses no timer or random number, leaves nothing behind that a real answer could
  show, and a failure in it is ignored. Startup stays far below Cloudflare's 1-second limit.
- Live check: 10 real open and 5 invented ids per source give the right status, at one request a second.

## 8. Phases and files
**Offline and online are separate.** `router:fetch` is the only command that downloads (source file, gazetteers, O*NET), into `dist-router/input/`. `router:build`, the full real build, `bench.mjs` and all tests read local files
only and work with no network. `probe-live.mjs`, `smoke.mjs`, deploys and benchmark runs use the network, are started by hand or by the daily workflow, and are never part of `test`, `build`, `eval` or `lint`.
"All packages present" is the only precondition.

Each phase ends with `pnpm lint && pnpm typecheck && pnpm test` passing plus its own check, and is reviewed before it is accepted. Phases that do not depend on each other may be built at once. Only these paths may change.
`scripts/router/town-names.json` and `src/router/state-banks.json` already exist, are complete for version 1, and are read only.
| Phase | Files (C create, M modify) | Own check |
|---|---|---|
| 1 Shared rules | C `src/router/words.ts`, `src/router/towns.ts`, `src/router/types.ts`, `tests/fixtures/router/words.json`, `tests/fixtures/router/towns.json`, `tests/fixtures/router/fields.json`, `tests/router-words.test.ts` | both languages agree in phase 2 |
| 2 Build | C `scripts/router/fetch.py`, `build_index.py`, `fields.py`, `ledger.py`, `related.py`, `requirements.txt` (duckdb, numpy, pyarrow pinned), `test_build.py`, `make_fixture.py` (all in `scripts/router/`), `tests/fixtures/router/source.json`, `tests/fixtures/router/index/**` (generated); M `package.json`, `.gitignore` (`dist-router/`) | `pnpm router:test-build`; one full real build |
| 3 Search | C `src/router/index-reader.ts`, `search.ts`, `employers.ts`, `titles.ts`, `recipes.ts`, `input.ts` (all in `src/router/`), `tests/router-search.test.ts`, `tests/router-employers.test.ts`, `tests/router-recipes.test.ts` | `node scripts/router/bench.mjs` (C) on the real build |
| 4 Live check | C `src/router/urls.ts`, `robots.ts`, `check.ts` (in `src/router/`), `tests/router-check.test.ts`, `tests/router-urls.test.ts`, `tests/fixtures/router/live.json` (one file: named cases of request, status, headers, body and expected result) | `scripts/router/probe-live.mjs` (C), run by hand |
| 5 Server | C `src/router/worker.ts`, `src/router/mcp.ts`, `wrangler.router.toml`, `scripts/router/static/{index.html,llms.txt}`, `tests/router-mcp.test.ts`, `tests/router-http.test.ts`; M `package.json` | `pnpm router:dev`, then an MCP client lists and calls every tool |
| 6 Skill | C `skills/us-jobs/SKILL.md` (the build copies it to `/skill.md`), `tests/router-skill.test.ts` (length, no client tool names, privacy rule present) | one tuning person end to end |
| 7 Benchmark | C `evals/router/config.json`, `run.mjs`, `web-proxy.mjs`, `judge.mjs`, `report.mjs` (in `evals/router/`), `tests/router-benchmark.test.ts`; generated, never committed: `dist-router/bench/<run id>/{preflight,attempts,judgments}/**` and `report.md` | the 12 tuning people |
| 8 Daily run | C `.github/workflows/router-daily.yml`, `publish.mjs`, `validate.mjs`, `smoke.mjs` (in `scripts/router/`), `tests/router-publish.test.ts`; M `package.json`, `README.md`, `AGENTS.md` | the publish tests, then a manual run with `--no-deploy` |

No npm package is added: MCP is small JSON-RPC (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) written by hand, and `input.ts` checks input by hand against
the same schema objects that `tools/list` returns. `package.json` scripts: `router:setup`, `router:fetch`, `router:build`, `router:test-build`, `router:dev`, `router:validate`, `router:deploy`, `router:smoke`. Python has one setup step, `pnpm router:setup` (`uv venv dist-router/venv` and
`uv pip install --python dist-router/venv/bin/python --require-hashes -r scripts/router/requirements.txt`), like `pnpm install`. After it, builds and tests run `dist-router/venv/bin/python -I ...` directly, so nothing can reach a package index. `test_build.py` replaces
`socket.socket` with one that raises, and DuckDB runs with `enable_external_access` limited to the input folder and extension loading off.

## 9. Answer shapes (`src/router/types.ts`)
```ts
type Place = string // a partition name
interface Common { next_step: string; index_built_at: string; source_snapshot_at: string; stale_warning?: string }
interface Job { title: string; employer: string; place: string
  date: string; date_basis: 'posted'|'first_seen'; date_only: boolean    // what days and order go by: YYYY-MM-DD if date_only, else with THH:MMZ
  posted: string | null; redated: boolean; state_inferred: boolean       // posted: the employer's own date, null: it gives none. date_basis posted: same as date;
                                                                         // first_seen: date is when the open dataset first held the posting
  remote: boolean; hybrid: boolean; type: 'full'|'part'|'contract'|'temporary'|'intern'|'not stated'; pay: string | null
  source: string; url: string; postings: number; also: string[]
  earlier_postings: number | null                                        // earlier URLs now gone; null: cannot tell; 0: none seen since earlier_postings_since
  listed_in: { towns: number; states: number }                           // at least; same employer and title
  details: { pay: Detail; location: Detail; duties: Detail } }
type Detail = 'stated' | 'not stated' | 'not checked'                    // not checked: we could not tell
interface SearchResult extends Common { jobs: Job[]; next_cursor: string | null; earlier_postings_since: string  // YYYY-MM-DD
  counts: { matches: number; by_title: { title: string; matches: number }[]; type_not_stated: number; town_unknown: number; state_unknown_in_index: number }
  held_back: { employer: string; count: number }[]
  filters_not_applied: { filter: string; reason: string }[]              // e.g. near, for REMOTE
  not_covered: string[] }                                                // fixed sentences plus any that apply to this search
interface EmployersResult extends Common { employers: { name: string; state: Place; matching_jobs: number; newest_match: string
  rows_in_state: number; jobs_link: string | null; summary: string }[]; not_covered: string[] }
interface CheckResult extends Common { results: { url: string; status: 'open'|'closed'|'unknown'; reason: string; checked_at: string | null   // null: the posting was not requested
  title?: string; posted?: string; closes?: string; text?: string }[] }
interface RecipesResult extends Common { recipes: { site: string; label: string; url: string; note: string }[] }
interface TitlesResult extends Common { titles: { title: string; related: string[] }[] }
```
**Counting.** Every count is of jobs (groups) after `days`, `near`, `type` and `exclude_title_words`, before paging and the employer cap, each group once over all
partitions. `matches` counts jobs matching any title. `by_title` has one entry per input title in input order, each counted on its own, so a job matching "nurse" and
"registered nurse" adds one to both and one to `matches`. `type_not_stated` is the part of `matches` with no type (0 when strict or when no `type` is asked). `town_unknown` counts jobs
passing every other filter but having no known town, only when `near` is used. `state_unknown_in_index` is the size of `UNKNOWN`.
`not_covered` always contains: "LinkedIn, Indeed and other sites were not searched; see search_recipes", "SmartRecruiters employers, and postings with no date that we cannot show to be new, are not in the index".
Fixtures give exact expected answers for overlapping titles, a missing town, and a valid town with no jobs of its own.
