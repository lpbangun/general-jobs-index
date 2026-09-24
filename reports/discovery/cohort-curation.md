# Cohort curation — honest shortfall record (M2, `cohort-48-curation`)

Generated 2026-09-24T03:00:00Z by `scripts/cohort-shortfall.ts` from `manifest/boards.json`.

## Verdict

**NOT CONVERGED: 39 of the frozen 48 approved entries are honestly sourced; 9 slots (structured 5, personio 4) could not be sourced honestly and are reported here instead of being guessed or fabricated**.

## Achieved vs frozen target

| bucket | target | achieved | shortfall |
|---|---:|---:|---:|
| approved entries | 48 | 39 | 9 |
| provider: greenhouse | 10 | 10 | 0 |
| provider: ashby | 8 | 8 | 0 |
| provider: lever | 8 | 8 | 0 |
| provider: workable | 6 | 6 | 0 |
| provider: structured | 5 | 0 | 5 |
| provider: personio | 4 | 0 | 4 |
| provider: smartrecruiters | 4 | 4 | 0 |
| provider: recruitee | 3 | 3 | 0 |
| sector: healthcare | 8 | 7 | 1 |
| sector: finance | 8 | 7 | 1 |
| sector: education | 7 | 6 | 1 |
| sector: manufacturing | 7 | 5 | 2 |
| sector: retail | 7 | 5 | 2 |
| sector: hospitality | 6 | 5 | 1 |
| sector: logistics | 5 | 4 | 1 |

Identity conservation: 39 approved entries = 39 employers = 39 domains = 39 boards (no duplicate identity).

## Why each short bucket is short

### provider `structured` — 0/5 (short 5)

no first-party (employer-owned) page carrying structured job data could be verified with >=1 US-eligible posting; the ported structured probe (JobPosting JSON-LD / the semantic posting shape) qualified nothing usable

- reports/discovery/cohort-seeds.json (142 seeds, 21 first-party structured seeds) -> reports/discovery/cohort-research.json: 0 structured candidates
- reports/discovery/structured-probe-pass.json (bounded second pass: 164 seeds -> 25 candidates, 1 structured detection, parse_error, no postings) — the single detection was JobPosting JSON-LD on an ATS-hosted page (jobs.lever.co/loftorbital/…, i.e. Lever's own markup), not a first-party employer page, and its structured verification ended parse_error ('Invalid URL' against the bare domain)
- two bounded enterprise career-page sweeps (~70 employer URLs, healthcare/manufacturing/retail/hospitality) returned only not_structured / http_error; Mayo Clinic and Deere were robots-disallowed
- the first-party pages that DID carry hiring data linked an ATS board instead (e.g. Brain Corp -> greenhouse:braincorporation, Brilliant.org -> lever:brilliant), which the provider mix already counts under the ATS families

### provider `personio` — 0/4 (short 4)

no personio board with >=1 US-eligible posting could be verified: the ported personio parser rejects the real feeds it was probed with, and the boards that do parse carry only non-US (DACH) postings

- reports/discovery/cohort-research.json: 6 pool-derived personio boards -> 4 parse errors 'personio returned an incomplete payload' (real feeds carry fields such as additionalOffices that the ported field set rejects) + 1 HTTP 404 (voiceline.jobs.personio.de) + 1 empty board (rhk.jobs.personio.de, 0 positions)
- reports/discovery/personio-probe.json: 6 further personio boards enumerated by public search with US-location postings -> 5 parse errors; distran.jobs.personio.com parses but all 3 postings are excluded by the ported gate (e.g. office 'Remote Texas (US)' is not a recognized US signal: the gate matches 'Remote (US)' / 'Remote - US' shapes and city names, not state names or the '(US)' parenthetical)
- the ported isUsEligible gate is verbatim ported behavior and is NOT changed by this feature (the gate's US-location shapes are recorded as a discovered issue instead)

### sector `healthcare` — 7/8 (short 1)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

### sector `finance` — 7/8 (short 1)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

### sector `education` — 6/7 (short 1)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

### sector `manufacturing` — 5/7 (short 2)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

### sector `retail` — 5/7 (short 2)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2). Retail is also the thinnest part of the pool: the verified retailer candidates are mostly direct-to-consumer tech brands, and the largest retail boards come from the 4-entry smartrecruiters bucket

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

### sector `hospitality` — 5/6 (short 1)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2). Hospitality has only 5 verified boards in the whole researched pool (2 of the 5 are the recruitee boards whose postings are currently all non-US)

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

### sector `logistics` — 4/5 (short 1)

the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)

- reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)

## Method (how the 39 entries were sourced)

- The 438-employer lead pool (`reports/discovery/employers.json`) and its 776 advisory leads were measured first: they are a tech-startup set, so sector coverage (retail/hospitality/logistics/manufacturing) had to come from the brief-permitted further research.
- `scripts/cohort-research.ts` (bounded, robots-prechecked, 5-way concurrent) verified every candidate with the repository's own adapter; its report is `reports/discovery/cohort-research.json` (142 seeds → 125 candidates → 104 verified → 77 with ≥1 US-eligible posting).
- Enumerations used only public surfaces: the employers' own ATS links, the public Workable / SmartRecruiters job-search APIs, public Recruitee boards, and public web search for boards whose postings name US locations.
- Identity was bound twice per entry: the ATS board page title (employer binding) and the employer's own site (`reports/discovery/domain-verify.json`). Three raw research records were corrected by evidence (Anterior, Fi, The Menta Education Group) and the corrections are recorded in `reports/discovery/cohort-selection.json`.
- Every approval is a `pending → approved` transition with a complete receipt; the reviewer's records (endpoint, statuses, titles, robots, terms, sector reason) live in `manifest/reviews.json`.
- One manifest-hygiene correction rode along (`scripts/cohort-curate.ts`): the pending `Deepl` entry's domain had been mis-derived from a source link as a fixture-forbidden social host (it trips the VAL-INV-011 code+data sweep); it is corrected to `deepl.com` with the employer's own careers page as its URL, and the entry stays `pending`.

## What a reviewer should do next

- The two unreachable buckets need either a new source lane (structured: a first-party structured career page that qualifies; personio: a parser fix upstream, since the ported parser rejects real feeds) or an explicit contract re-scope. Neither is a guessing problem: the evidence above shows what was probed.
- `manifest/boards.json` keeps all 88 pending entries listed (never silently absent); the 39 approved entries are the ingest set.
