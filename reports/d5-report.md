# D5 evidence report — two real cycles against the live boards

Feature `cycle-report-d5` (milestone `real-cycles`), 2026-09-24. This report is
committed to the repo; the raw evidence it cites is committed under
`reports/cycle-1/`, `reports/cycle-2/`, `reports/d5/`, `reports/deploy/` and
`docs/runbook.md`.

**Verdict: NOT CONVERGED on the frozen cohort target** (39 of 48 approved
entries achieved + a declared shortfall of 9 — §10), and **NOT CONVERGED on one
review-minutes component** (cohort-curation minutes were never captured; the
cost table's curation column is a disclosed reconstruction — §6). Everything
else in the D5 scope converged: both cycles ran 39/39 `ok`, zero
failed/partial/quarantined boards, zero retirements, strict timestamped
freshness advance on every board, and the bytes/page NFR holds.

## 0. Identity and headline numbers

| fact | value |
|---|---|
| live URL | `https://general-jobs-index.lpbangun.workers.dev` |
| deploy identity | this feature re-deploys after its last commit so `deployed_sha == HEAD` (rule: `reports/deploy/README.md` §3); the live battery transcript is `reports/d5/live-crosscheck.txt` and the final identity re-check is recorded in the feature handoff |
| D1 database | `general-jobs-index` (`c91f7a0a-9609-4f74-b65a-a0a3c1f8ebe1`, ENAM) — retained, never deleted |
| cycle 1 | key `cycle1-20260924T055508Z` · `started_at` **2026-09-24T05:55:21.150Z** · `completed_at` 2026-09-24T06:31:14.848Z |
| cycle 2 | key `cycle2-20260924T070543Z` · `started_at` **2026-09-24T07:05:50.412Z** · `completed_at` 2026-09-24T07:39:47.436Z |
| gap (start-to-start, run receipts) | **70m29.262s** (inside the ≥30 min / ≤~2 h bounds) |
| boards attempted | 39/39 approved in both cycles — **39 ok / 0 failed / 0 partial / 0 quarantined**; 88 pending skipped (`skipped:not_approved`, never fetched) |
| HTTP requests / bytes | cycle 1: 1,068 / 63,984,988 · cycle 2: 1,068 / 63,366,215 |
| verified / opened / closed | cycle 1: 2,342 / 2,250 / 0 · cycle 2: 2,342 / 0 / 0 |
| `excluded_non_us` (ported gate refusals, receipted per board) | cycle 1: 2,281 across 21 boards · cycle 2: 2,280 across 21 boards |
| live DB rows | jobs 2,342 · job_observations 2,342 · changes 2,342 · signals 8 · promotions 8 · board_sources 127 (39 approved / 88 pending / 0 retired) · canonical_source_snapshots 82 · board_runs 84 (`reports/d5/db-live-table-counts.json`) |
| exports published (`pnpm publish:snapshot -- --remote`) | `jobs.jsonl` 2,342 lines (2,720,306 B) · `changes.json` 2,342 entries (1,197,649 B) · fingerprint `fnv1a32:a6268594:2342` · run `publish:2026-09-24T08:08:27.768Z` (`reports/d5/publish-snapshot.txt`) |
| gates | `pnpm typecheck && pnpm eval && pnpm build` exit 0 · `pnpm test` 472 pass / 0 fail · `pnpm lint` OK (`reports/d5/gates/`) |

Cycle timestamps come from the D1 `ingestion_runs` run receipts (decision #55),
re-read live and pasted in `reports/cycle-2/ingestion-runs.json`; the gap is
`07:05:50.412Z − 05:55:21.150Z = 70m29.262s`. The same evidence file shows the
two `deploy-smoke-*` rows (04:55Z failed, 05:09Z success) — they are deploy-time
smoke fetches, not cycles, and are not part of the gap (§6.4).

## 1. What ran

* **Cycle 1** — `pnpm ingest -- --run-key cycle1-20260924T055508Z --remote`:
  every approved manifest board attempted exactly once, full-board fetches,
  per-board `board_runs` receipts, manifest write-back
  (`last_fetched_at`/`last_status` for all 39) committed as evidence. Evidence:
  `reports/cycle-1/README.md` + `run-receipts.json` + `board-runs-remote.json` +
  pre/post snapshots.
* **Cycle-1 replay proof** — the same key re-run returned `kind:"replayed"` with
  identical counters and zero DB mutations (`reports/cycle-1/replay-receipts.json`,
  `post-replay-*`), the real idempotency leg.
* **Cycle 2** — fresh key, same 39 boards, per-entry prove-or-retire executed
  (§10), freshness c1→c2 proof captured (§9). Evidence: `reports/cycle-2/`.
* **Write-back** — the cycle rewrote exactly the 39 approved entries'
  `last_fetched_at`/`last_status`; zero pending/retired lines touched
  (`reports/cycle-2/README.md` §write-back). Committed.
* **Receipts** — DB run receipts (`ingestion_runs`/`board_runs`) plus the
  committed per-cycle `run-receipts.json`. When collecting cycle receipts,
  export-publish rows are filtered out by `metrics_json.kind == 'publish'`
  (receipt-collection note); the filtered collection is
  `reports/d5/db-ingestion-runs-cycle-receipts.json` (4 rows: 2 smoke + 2
  cycles), while `reports/d5/db-ingestion-runs-all.json` shows the 5 rows
  including the `publish`/`published` row.

## 2. Net-new baseline (definition, decision #46)

* **Net-new verified employers** = approved-cohort employers absent from
  oh-shi's startup registry → **39/39** (the zero-match check is §7.1).
* **Net-new US-eligible jobs** = jobs first-seen during our cycles:
  **2,250 first-seen during cycle 1** plus **92 first-seen during the disclosed
  deploy-smoke fetch** before cycle 1 (both after index creation) = **2,342
  verified rows** (`reports/d5/db-counts.json`: `first_seen_in_cycles` 2,250,
  `first_seen_pre_cycle` 92, min `first_seen_at` 2026-09-24T04:56:09.071Z, max
  2026-09-24T06:30:20.766Z). Cycle 2 opened 0 new rows (stable posting set).
* **Overlap vs oh-shi's corpus**: 0 matching jobs on `canonical_url` and 0 on
  `external_id` (§7.2) — the 2,342 rows are net-new against the local corpus
  snapshot too.

All headline totals reconcile under this baseline: 39 employers and 2,342 jobs
across every breakdown below.

## 3. Breakdowns (the same two metrics: employers + US-eligible jobs)

All rows are the live D1 `jobs` table (2,342 rows, all `open`, all carrying a
US-eligible `geography_status` label); employer counts are the manifest's
approved entries. Cross-check: the DB's per-board `sector`/`provider` match the
manifest's reviewed values on all 37 job boards (0 mismatches,
`reports/d5/db-jobs-by-board-sector-provider.json`).

### 3.1 By industry (sector)

| sector | verified employers | US-eligible jobs |
|---|---:|---:|
| retail | 5 | 953 |
| healthcare | 7 | 442 |
| hospitality | 5 | 273 |
| education | 6 | 201 |
| manufacturing | 5 | 198 |
| finance | 7 | 145 |
| logistics | 4 | 130 |
| **total** | **39** | **2,342** |

Source: `reports/d5/db-jobs-by-sector.json` (live SQL `GROUP BY sector`) +
`manifest/boards.json` (reviewed sector per employer).

### 3.2 By employer type/size (decided taxonomy, decision #47)

Buckets: `large(≥1000)` | `mid(250–999)` | `small(<250)` | `unknown`.

| bucket | verified employers | US-eligible jobs |
|---|---:|---:|
| large (≥1000 employees) | 0 | 0 |
| mid (250–999 employees) | 0 | 0 |
| small (<250 employees) | 0 | 0 |
| **unknown** | **39** | **2,342** |

**Data source: none available — stated explicitly, not folded away.** No
employee-count field exists anywhere in the mission's collected artifacts
(`manifest/boards.json`, `manifest/reviews.json`, the discovery reports under
`reports/discovery/`, or any D1 table), and the M3 network policy authorizes
fetching only manifest-approved boards via their canonical endpoints — no
employer-size dataset was cleared or fetched. The six provider payloads the
cohort uses expose posting data, not headcount. (oh-shi's corpus does carry
`employeeRange` values, but only for its own 12 seed companies, which have zero
overlap with this cohort — §7.) The unknown bucket is therefore all 39
employers / 2,342 jobs, counted explicitly.

For scale context only (not an employee count, not bucketed into the taxonomy):
the cost table (§6) carries each board's c2 `observed_open_count` — the number
of postings the complete payload reported, from 0 (two complete zero-job boards)
to 856 (`NationalVision1`).

Recommendation (out of scope here): filling this dimension needs a cleared
employer-size source; none was in the mission's approved source set.

### 3.3 By occupational family (role_family)

| role_family | US-eligible jobs | verified employers contributing |
|---|---:|---:|
| Other | 1,389 | 37 |
| GTM | 519 | 32 |
| Engineering | 195 | 28 |
| Operations | 82 | 20 |
| Data and research | 63 | 17 |
| Product | 59 | 15 |
| People operations | 35 | 12 |
| **total** | **2,342** | — |

Source: `reports/d5/db-jobs-by-role-family.json` (live SQL `GROUP BY
role_family`). The taxonomy is the ported `classifyRole` output (multi-family
coverage across the cohort); **`Other` is counted explicitly** — it is the
classifier's honest residual (1,389 rows), never hidden. "Employers
contributing" counts distinct boards with ≥1 row in that family (a board can
appear in several families).

### 3.4 By ATS / first-party source

| provider | verified employers | US-eligible jobs |
|---|---:|---:|
| smartrecruiters | 4 | 1,016 |
| lever | 8 | 420 |
| greenhouse | 10 | 414 |
| workable | 6 | 340 |
| ashby | 8 | 145 |
| recruitee | 3 | 7 |
| **total** | **39** | **2,342** |

Source: `reports/d5/db-jobs-by-provider.json` (live SQL `GROUP BY provider`) +
the manifest's ATS mix. Reconciles with the manifest: greenhouse 10/10, ashby
8/8, lever 8/8, workable 6/6, recruitee 3/3, smartrecruiters 4/4; the two
zero-achieved families (`structured` 0/5, `personio` 0/4) are the declared
shortfall, not silent omissions (§10).

## 4. Unsupported sources and unknown categories (explicit counts)

**Unsupported sources:**

| item | count | note |
|---|---:|---|
| approved-cohort boards on an unsupported adapter family | **0** | every approved board uses one of the repo's supported adapters |
| provider families with 0 achieved entries | 2 | `structured` 0/5, `personio` 0/4 — a declared sourcing shortfall (evidence-backed, `reports/discovery/cohort-shortfall.json`), not an unsupported adapter |
| discovery sources not collectable | 7 of 13 | `awaiting_permission` 5 + `manual_import` 2 (`manifest/sources.json`); cleared/collectable 6 |

**Unknown categories (all explicit; zeros stated as 0):**

| category | count |
|---|---:|
| employer type/size `unknown` | 39 employers / 2,342 jobs |
| `role_family` = `Other` | 1,389 jobs |
| `geography_status` unknown/unlabeled | **0** (all 2,342 labeled: `us_location` 2,089 · `remote_us` 200 · `remote_unspecified_global` 53) |
| zero-job boards (decision #45) | 2 — `odysseyhotelgroup`, `thehospitalityrecruiters` (complete zero-job snapshots, listed, not folded away) |
| boards with no verified payload ever | **0** |
| confirmed-closed rows | **0** (`closed_at IS NOT NULL` = 0; no closure occurred in either cycle — retention behavior is carried by the offline lifecycle fixtures, VAL-LIFE-009..013) |
| quarantined snapshots | **0** in both cycles |
| jobs outside the approved registry | **0** (`COUNT(DISTINCT board_id) FROM jobs` 37 ⊆ approved 39) |

## 5. bytes/page (VAL-CYC-028, decision #48)

Measured live on a **20-row DEFAULT compact page**:

```
curl -s -o /dev/null -w 'bytes_20row_default=%{size_download}\n' \
  "https://general-jobs-index.lpbangun.workers.dev/api/v1/search?limit=20"
bytes_20row_default=24113
```

* **Measured: 24,113 bytes** for 20 rows (default `limit=20`, compact — shape
  check: 0 summaries >220 chars, 0 inline descriptions; `?fields=full` carries
  the descriptions). Transcript: `reports/d5/live-bytes-page.txt`.
* **Baseline (decision #48): 700KB / 100 rows = 700,000 B / 100 = 7,000
  bytes/row**; the 20-row equivalent is **140,000 bytes**.
* **Numeric comparison / ratio: 24,113 / 140,000 = 0.172** (≈1/5.8 of the
  baseline; per-row 1,206 B vs 7,000 B — same ratio).
* **NFR:** "typical 20-row compact page ≤200KB" — 24,113 B ≤ 204,800 B →
  **holds, with 8.5× headroom.**

## 6. Cost per employer (VAL-CYC-029, decision #50)

**Capture method (disclosed):** HTTP requests come from the authoritative D1
`board_runs` receipts per board per cycle (cross-checked against the committed
`reports/cycle-<N>/cost-inputs.json`: 0 mismatches on both cycles,
`reports/d5/cost-crosscheck.json`). Review minutes come from
`reports/review-time-log.md`, captured as wall-clock session time during the
activity; cycle-level ops minutes are attributed per employer by **uniform
split** (disclosed below, not stopwatch-per-employer). Cost is reported, never
budgeted.

### 6.1 Review-minute buckets (the sources of the two minute columns)

| bucket | minutes | basis | per-employer allocation |
|---|---:|---|---|
| Board-resolution pass (7 approvals of 9 candidates) | 52 (measured) | `reports/review-time-log.md` — board binding + robots/terms policy + US-yield review | 52/9 = **5.78 min** to each of the 7 approved boards; the 11.56 min spent on the 2 candidates that stayed pending is not attributable to a verified employer |
| Cohort curation (32 selections) | 0 measured → **185.6 reconstructed** | minutes were never captured; the log offers the measured 5.8 min/board basis as a **disclosed reconstruction** | **5.8 min/employer**, disclosed as reconstruction — never presented as observed |
| Cycle-1 ops (launch + monitoring + evidence) | 55 (measured) | run wall-clock 05:55:21Z → 06:31:14Z + evidence window | 55/39 = **1.41 min/employer** (uniform split) |
| Cycle-2 ops (launch + monitoring + evidence) | 45 (measured) | run wall-clock 07:04:54Z → 07:39:47Z + evidence window | 45/39 = **1.15 min/employer** (uniform split) |
| D5 evidence collection + report build (this feature) | 25.22 (measured) | session wall-clock 2026-09-24T08:02:41Z → 08:27:54Z (first evidence command → report freeze) | 25.22/39 = **0.65 min/employer** (uniform split) |
| D5 report finalization + commit + deploy + live cross-check | logged live | post-report window | logged as its own row in `reports/review-time-log.md` (same uniform-split rule); not in the per-employer table |

### 6.2 Per-employer cost table (every verified employer, both components)

| employer | board_id | provider | c1 requests | c2 requests | requests total | observed review min | reconstructed min (disclosed basis) | total min | c2 observed open postings (scale context) |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| Alexander Dennis | `alexander-dennis` | workable | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 7 |
| Anterior | `anterior` | ashby | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 5 |
| Arrive Logistics | `arrivelogistics` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 37 |
| Artificial Intelligence Underwriting Company | `aiuc` | ashby | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 13 |
| Berkshire Hathaway Homestate Companies | `bhhc` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 1 |
| Best Logistics Group | `bestlogisticsgroup` | recruitee | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 7 |
| Bombas | `bombas` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 12 |
| CSC Generation | `cscgeneration-2` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 70 |
| Care Access | `careaccess` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 32 |
| Carewell | `carewell` | workable | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 3 |
| Cargomatic | `cargomatic` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 6 |
| Convene Hospitality Group | `convene` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 21 |
| Coursera | `coursera` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 9 |
| Duolingo | `duolingo` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 37 |
| Experian | `Experian` | smartrecruiters | 39 | 39 | 78 | 3.21 | 5.8 | 9.01 | 35 |
| FVI School of Nursing and Technology | `fvi-school-of-nursing-and-technology` | workable | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 17 |
| Fi | `fi` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 12 |
| Findigs | `findigs` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 4 |
| Flexport | `flexport` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 80 |
| Indian Creek School | `indiancreekschool` | workable | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 2 |
| Insomnia Cookies | `insomniacookies` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 250 |
| Lakeshore Learning Materials, LLC | `Lakeshore` | smartrecruiters | 125 | 125 | 250 | 3.21 | 5.8 | 9.01 | 123 |
| LatchBio | `LatchBio` | ashby | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 16 |
| Maven Clinic | `mavenclinic` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 35 |
| Middesk | `middesk` | ashby | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 18 |
| Motel One | `MotelOne` | smartrecruiters | 4 | 4 | 8 | 3.21 | 5.8 | 9.01 | 2 |
| National Vision | `NationalVision1` | smartrecruiters | 865 | 865 | 1730 | 3.21 | 5.8 | 9.01 | 856 |
| Odyssey Hotel Group | `odysseyhotelgroup` | recruitee | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 0 |
| Oklo | `oklo` | greenhouse | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 3 |
| Oscilar | `oscilar` | ashby | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 16 |
| Phoenix Home Care and Hospice | `phoenix-home-care-and-hospice` | workable | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 304 |
| Reframe Systems | `reframesystems` | ashby | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 2 |
| Relativity Space | `relativity` | greenhouse | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 179 |
| Ro | `ro` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 33 |
| SentiLink | `sentilink` | ashby | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 58 |
| The Hospitality Recruiters | `thehospitalityrecruiters` | recruitee | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 0 |
| The Menta Education Group | `menta` | lever | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 13 |
| Thomas Creek Woodworks | `thomascreek` | workable | 1 | 1 | 2 | 3.21 | 5.8 | 9.01 | 7 |
| Turquoise Health | `turquoise-health` | ashby | 1 | 1 | 2 | 8.99 | 0 | 8.99 | 17 |
| **TOTALS (39 employers)** | | | **1068** | **1068** | **2136** | **165.65** | **185.6** | **351.25** | |

### 6.3 Reconciliation

* Requests: the table's `requests_total` sums to **2,136 = 1,068 (cycle 1) +
  1,068 (cycle 2)**, matching the run receipts' totals exactly.
* Minutes: `observed` sums to **165.65 min** (55 + 45 + 25.22 + 7×5.78 rounded
  per row); `reconstructed` sums to **185.6 min** (32 × 5.8); total **351.25
  min** across 39 employers (≈9.01 min/employer including the disclosed
  reconstruction, ≈4.25 min/employer observed-only).
* Per-employer minute values are rounded to 2 decimals; totals are the sums of
  the displayed values.

### 6.4 Deploy-smoke cost disclosure (separate from the cycle table)

The per-employer table above **covers cycle receipts only** (both cycles). The
disclosed deploy-time smoke fetches are additionally receipted in D1 and are
**not** in the table: the authoritative query
`SELECT ... FROM board_runs WHERE run_key LIKE 'deploy-smoke-%'` returns **6
board requests / 4,249,250 bytes across the two smoke runs** (`arrivelogistics`
1+1, `duolingo` 1+1, `middesk` 1+1; 2 failed at the persist step with
`spawn E2BIG` after their fetch, 4 `ok`) and produced **92 job rows** (37 from
run 1 + 55 from run 2). The earlier `d1-db-deploy` disclosure quoted 3 requests /
2,124,625 bytes — that is one run's counter; the authoritative both-run total is
6 / 4,249,250 (receipts: `reports/d5/db-board-runs-all.json` smoke rows,
`reports/deploy/smoke-cycle-receipts.json`).

## 7. Overlap vs oh-shi (READ-ONLY) — VAL-CYC-030 / VAL-CYC-031

`/home/logani/projects/oh-shi` was used strictly read-only (reads/`rg` only; no
write command ran there).

### 7.1 Startup registry — all 39 approved-cohort employers outside

**Artifacts named:** `/home/logani/projects/oh-shi/lib/startup-directory.ts`
(the YC-directory startup registry surface, `YcCompany`/`classifyYcCompany`),
`/home/logani/projects/oh-shi/lib/domain-registry.ts` (startup domain registry:
permission/alias/acquisition surfaces) and
`/home/logani/projects/oh-shi/drizzle/0003_startup_domain_registry.sql` (the
`startup_domains*` table DDL).

**Check** (`reports/d5/ohshi-registry-check.txt`): the 78-line pattern file (39
employer names + 39 domains) searched over those surfaces with word-anchored
fixed-string matching:

```
jq -r '.[] | select(.review_status=="approved") | .employer, .domain' manifest/boards.json > /tmp/gji-cohort-names.txt
rg -i -w -F -f /tmp/gji-cohort-names.txt \
  /home/logani/projects/oh-shi/lib/startup-directory.ts \
  /home/logani/projects/oh-shi/lib/domain-registry.ts
rg_exit=1   # zero matches
```

Zero matches over the named registry artifacts; zero over the migration surface;
zero over the whole oh-shi repo except the two sector-map lines disclosed below.
**Conclusion: all 39 approved-cohort employers (names and domains) are outside
oh-shi's startup-registry surfaces.**

Disclosures for completeness:

* The contract block's verbatim command (`rg -i -f`, unanchored regex) prints 36
  lines over those two files — all substring noise from the 2-character employer
  names `Fi` and `Ro` matching code words like "Fixed", "verified",
  "prohibited", "sourceClassification". No line contains a cohort identity; the
  word-anchored check is the accurate one.
* An extra whole-repo sweep (same anchored patterns, `--glob '!node_modules'`)
  finds exactly 3 lines: `middesk.com` and `flexport.com` in
  `/home/logani/projects/oh-shi/lib/types.ts`'s `CONTEXT_DOMAIN_OVERRIDES`
  (a sector-classification override table, not registry membership) and one
  `evals/normalization.test.ts` fixture line. The same taxonomy table is ported
  into this repo (`src/lib/types.ts`) as ported data. These are **not**
  startup-registry entries; disclosed here so the check is not overstated.
* Scope note: the check covers oh-shi's checked-in registry surfaces (the
  artifacts the contract names). oh-shi's production D1 registry contents are
  not inspectable within the mission's zero-network rules, so the claim is
  bounded to those surfaces — stated, not glossed.

### 7.2 Job overlap vs the local corpus snapshot

**Artifact named:** `/home/logani/projects/oh-shi/lib/seed.ts` — `seedJobs`
(:299, 8 jobs, `DATA_AS_OF = "2026-07-23T07:30:00.000Z"`) and the 12 seed
company profiles (:9, `seedCompanies` :347). **Matching keys (decision #51):**
`canonical_url` first, then `external_id`; employers matched by domain (exact,
lowercased) then by name (case-insensitive).

| metric | value |
|---|---:|
| our approved employers vs corpus companies | 39 vs 12 |
| matching employers by domain | **0** |
| matching employers by name | **0** |
| our jobs vs corpus jobs | 2,342 vs 8 |
| matching jobs by `canonical_url` | **0** |
| matching jobs by `external_id` (on the remainder) | **0** |

Raw comparison: `reports/d5/ohshi-corpus-overlap.json`; the oh-shi extracts are
in that file's inputs (derived from `lib/seed.ts` by read-only `sed`/`rg`).

## 8. Refresh-age distribution (VAL-CYC-032, decision #49)

Report time **2026-09-24T08:03:58Z**; age = report time − `last_verified_at`
(jobs/boards) or − `last_successful_at` (the two zero-job boards' registry rows).
Buckets exactly `<24h | 24–48h | 2–7d | >7d | unknown`.

| bucket | boards | jobs |
|---|---:|---:|
| `<24h` | 39 | 2,342 |
| `24–48h` | 0 | 0 |
| `2–7d` | 0 | 0 |
| `>7d` | 0 | 0 |
| `unknown` (no verified payload) | 0 | 0 |
| **total** | **39** | **2,342** |

Arithmetic: cycle 2 finished 2026-09-24T07:39:47.436Z, ~25 min before the report
time, so every refreshed row falls in `<24h`; nothing is unrefreshed (0
failed/partial boards) and nothing lacks a verified payload (0 unknown). Per-row
inputs: `reports/d5/refresh-age.json`, `reports/d5/refresh-age-boards.json`,
`reports/d5/db-jobs-by-board.json`, `reports/d5/db-board-sources-approved.json`.

## 9. Freshness proof (VAL-CYC-033, decision #55)

**This is timestamped advance from run receipts and row timestamps — not cron
config, not a schedule, not headline totals.** The source is the same SQL as
VAL-CYC-018 (`SELECT board_id, MAX(last_verified_at) ... GROUP BY board_id`
after each cycle), pasted in `reports/cycle-2/freshness-c1-c2.json` and
`reports/cycle-2/per-job-freshness-pairs.json`; the c1 side is
`reports/cycle-1/post-cycle-jobs-by-board.json` (byte-identical to the
pre-cycle-2 capture for all 37 boards).

### 9.1 Per-board c1 → c2 advance (all 37 job boards, no sample, no exclusions)

| board_id | c1 MAX(last_verified_at) | c2 MAX(last_verified_at) | strict advance |
|---|---|---|---|
| `Experian` | 2026-09-24T06:21:36.168Z | 2026-09-24T07:28:47.661Z | true |
| `Lakeshore` | 2026-09-24T06:22:16.768Z | 2026-09-24T07:29:28.193Z | true |
| `LatchBio` | 2026-09-24T06:01:20.211Z | 2026-09-24T07:10:02.855Z | true |
| `MotelOne` | 2026-09-24T06:30:02.868Z | 2026-09-24T07:38:18.192Z | true |
| `NationalVision1` | 2026-09-24T06:23:51.028Z | 2026-09-24T07:31:20.835Z | true |
| `aiuc` | 2026-09-24T05:55:35.335Z | 2026-09-24T07:05:56.357Z | true |
| `alexander-dennis` | 2026-09-24T06:20:32.821Z | 2026-09-24T07:27:36.089Z | true |
| `anterior` | 2026-09-24T06:00:56.255Z | 2026-09-24T07:09:40.391Z | true |
| `arrivelogistics` | 2026-09-24T06:17:03.827Z | 2026-09-24T07:24:10.942Z | true |
| `bestlogisticsgroup` | 2026-09-24T06:30:20.766Z | 2026-09-24T07:38:40.558Z | true |
| `bhhc` | 2026-09-24T06:12:14.161Z | 2026-09-24T07:19:58.858Z | true |
| `bombas` | 2026-09-24T06:09:49.172Z | 2026-09-24T07:17:49.872Z | true |
| `careaccess` | 2026-09-24T06:04:25.296Z | 2026-09-24T07:12:54.910Z | true |
| `carewell` | 2026-09-24T06:20:54.852Z | 2026-09-24T07:28:06.108Z | true |
| `cargomatic` | 2026-09-24T06:09:22.501Z | 2026-09-24T07:17:26.584Z | true |
| `convene` | 2026-09-24T06:10:20.105Z | 2026-09-24T07:18:21.374Z | true |
| `coursera` | 2026-09-24T06:06:28.876Z | 2026-09-24T07:14:32.302Z | true |
| `cscgeneration-2` | 2026-09-24T06:15:51.319Z | 2026-09-24T07:23:01.101Z | true |
| `duolingo` | 2026-09-24T06:07:01.940Z | 2026-09-24T07:14:59.975Z | true |
| `fi` | 2026-09-24T06:16:41.583Z | 2026-09-24T07:23:50.584Z | true |
| `findigs` | 2026-09-24T06:12:38.024Z | 2026-09-24T07:20:24.270Z | true |
| `flexport` | 2026-09-24T06:07:49.882Z | 2026-09-24T07:15:57.395Z | true |
| `fvi-school-of-nursing-and-technology` | 2026-09-24T06:17:31.333Z | 2026-09-24T07:24:39.495Z | true |
| `indiancreekschool` | 2026-09-24T06:17:59.798Z | 2026-09-24T07:25:04.445Z | true |
| `insomniacookies` | 2026-09-24T06:13:52.510Z | 2026-09-24T07:21:38.014Z | true |
| `mavenclinic` | 2026-09-24T06:05:29.907Z | 2026-09-24T07:13:45.133Z | true |
| `menta` | 2026-09-24T06:13:33.173Z | 2026-09-24T07:21:17.050Z | true |
| `middesk` | 2026-09-24T06:01:48.663Z | 2026-09-24T07:10:27.159Z | true |
| `oklo` | 2026-09-24T06:03:57.329Z | 2026-09-24T07:12:28.411Z | true |
| `oscilar` | 2026-09-24T06:02:17.083Z | 2026-09-24T07:10:53.481Z | true |
| `phoenix-home-care-and-hospice` | 2026-09-24T06:18:27.720Z | 2026-09-24T07:25:25.197Z | true |
| `reframesystems` | 2026-09-24T06:02:52.148Z | 2026-09-24T07:11:28.767Z | true |
| `relativity` | 2026-09-24T05:56:32.080Z | 2026-09-24T07:06:25.717Z | true |
| `ro` | 2026-09-24T06:12:59.630Z | 2026-09-24T07:20:50.054Z | true |
| `sentilink` | 2026-09-24T06:11:10.964Z | 2026-09-24T07:19:03.877Z | true |
| `thomascreek` | 2026-09-24T06:21:15.252Z | 2026-09-24T07:28:27.646Z | true |
| `turquoise-health` | 2026-09-24T06:03:18.070Z | 2026-09-24T07:12:01.223Z | true |

All 37 boards strictly advanced; **0 non-advancing**; no board is excluded as
failed/quarantined because none failed (the exclusion clause is vacuous and
stated, not silently applied).

### 9.2 Per-job samples (3, one per provider family) and the zero-job boards

| job_id (sample) | provider | c1 last_verified_at | c2 last_verified_at | strict advance |
|---|---|---|---|---|
| `job_smartrecruiters_Experian_744000138956859_eb0d78cf58e56bd3` | smartrecruiters | 2026-09-24T06:21:36.168Z | 2026-09-24T07:28:47.661Z | true |
| `job_recruitee_bestlogisticsgroup_2362944_f07dc6cb36a435e7` | recruitee | 2026-09-24T06:30:20.766Z | 2026-09-24T07:38:40.558Z | true |
| `job_greenhouse_relativity_8079471002_086a08ab005b98cf` | greenhouse | 2026-09-24T05:56:32.080Z | 2026-09-24T07:06:25.717Z | true |

| zero-job board | registry last_successful_at after cycle 1 | after cycle 2 | strict advance |
|---|---|---|---|
| `odysseyhotelgroup` | 2026-09-24T06:30:39.425Z | 2026-09-24T07:38:59.424Z | true |
| `thehospitalityrecruiters` | 2026-09-24T06:30:57.939Z | 2026-09-24T07:39:21.939Z | true |

The two zero-job boards have no `jobs` rows to sample; their registry rows
(`board_sources.last_successful_at`) advanced strictly instead — they are
complete zero-job snapshots, not failures.

## 10. Verified vs stale/unknown; failures, quarantines, retirements (VAL-CYC-034)

**Data-state labeling used consistently in this report:** *verified* = a row
carrying a `last_verified_at` from a complete, gate-passed payload; *stale* = a
row whose last successful verification is older than the latest cycle; *unknown*
= a row/board with no verified payload.

| state | count |
|---|---:|
| verified rows (complete payload, both cycles) | 2,342 / 2,342 |
| stale rows | **0** (no failed/partial fetch in either cycle; every row re-verified in cycle 2) |
| unknown rows (never verified) | **0** |
| boards with zero jobs but a verified empty payload | 2 (listed in §4) |

### 10.1 Failure/quarantine/retirement disclosure (mapped to the cycle evidence)

* **Failed/partial fetches (VAL-CYC-010 / VAL-CYC-021):** none occurred — both
  cycles are 39/39 `ok` with `error: null` on every receipt
  (`reports/d5/db-board-runs-all.json`), so no row could be auto-closed by a
  non-complete payload. Closure state pasted before and after: `closed` is 0 on
  every board in both cycles, live `SUM(closed_at IS NOT NULL) = 0`. The
  failed-fetch bookkeeping (attempt fields move, freshness does not) is carried
  by the offline `evals/ingest-bookkeeping.test.ts`.
* **Quarantine (VAL-CYC-020):** no real quarantine occurred — 39 `accepted` /
  0 `quarantined` snapshots per cycle (`reports/d5/db-snapshot-statuses.json`,
  `reports/cycle-2/guard-*.json`). There is no real before/after quarantine pair
  to paste because the event did not occur; the zero-mutation quarantine
  behavior is carried by the D3/VAL-LIFE offline fixtures. Stated, not hidden.
* **Prove-or-retire (VAL-CYC-016/017, VAL-MAN-039/040):** executed per entry —
  **7/7 proven** (3 recruitee + 4 smartrecruiters), each with a complete verified
  fetch in both cycles and an `accepted` snapshot with `missing_count: 0`; the
  two zero-job recruitee boards are complete zero-job snapshots. **Zero
  retirements; no `manifest/receipts/retire-*.md` was needed or written.**
  Identity conservation: the 7-entry sorted array is byte-identical pre/post
  cycle 2 (`reports/cycle-2/conservation-*.json`). Verdicts:
  `reports/cycle-2/prove-or-retire.json`; live coverage reports all 7 `proven`
  (`reports/d5/coverage-live-pre-report.json`).

### 10.2 NOT CONVERGED statement (verbatim)

**NOT CONVERGED — frozen cohort target:** 39 of the frozen 48 approved entries
were honestly sourced; 9 slots (structured 5, personio 4) could not be sourced
honestly and are recorded, with evidence, as a declared shortfall in
`reports/discovery/cohort-shortfall.json` (user-amended acceptance 2026-09-24:
the target stays frozen as `contract_target` and is never weakened; verdict
language stays NOT CONVERGED while slots remain). Root causes are documented
there (no verifiable first-party structured source; the ported personio parser
rejects modern feeds; the ported US gate excludes state-name/`(US)`-parenthetical
locations — recorded as upstream reports under `reports/upstream/`, port
fidelity ruled verbatim by the user).

**NOT CONVERGED — cohort-curation review minutes:** the curation session never
recorded wall-clock minutes; the cost table's curation column (5.8 min/employer)
is a **disclosed reconstruction** from the measured board-resolution rate, never
presented as observed time. The gap is stated in `reports/review-time-log.md`.

**Converged (for contrast, no failure disguised):** both cycles ran on schedule
with 39/39 `ok`; freshness advanced strictly on every board; bytes/page NFR
holds; the snapshot publish verified counts + fingerprint; the live happy-path
battery passes.

## 11. Snapshot publish and live cross-check

* `pnpm publish:snapshot -- --remote` → verified counts `jobs:2342, open:2342,
  closed:0, changes:2342`, fingerprint `fnv1a32:a6268594:2342`, atomic rename,
  exports regenerated (`reports/d5/publish-snapshot.txt`; exports are gitignored
  generated artifacts — the counts are recorded here).
* **Live happy-path cross-check (VAL-CROSS-006)** over
  `https://general-jobs-index.lpbangun.workers.dev`: all five endpoints 200 with
  strong ETags and `If-None-Match → 304 / size_download=0`; unknown param 400;
  unknown id 404; the crafted pre-history cursor → 410 `checkpoint_expired` with
  the exact full ported message; compact rows 0×>220-char summaries and 0 inline
  descriptions (`?fields=full` carries descriptions); every row carries the
  provenance sextet + `last_verified_at` + `geography_status`; `jobs/:id`
  round-trips the search row's identity fields; the changes cursor round-trip
  preserves exclusive `(occurredAt,id)` order; coverage matches the
  manifest/DB (39 approved, distinct boards 39, per-sector/per-provider counts
  identical, prove-or-retire 7×`proven`); `/llms.txt` lists the endpoints and
  the license scope line; pending boards contribute 0 job rows. Full transcript:
  `reports/d5/live-crosscheck.txt` (battery 1, before the feature's re-deploy);
  a second battery run after the re-deploy is saved as
  `reports/d5/live-crosscheck-post-deploy.txt`, and the deploy-identity re-check
  after the last commit is recorded in the feature handoff.

## 12. Evidence index

| file | what it holds |
|---|---|
| `reports/cycle-1/`, `reports/cycle-2/` | the two cycles' committed evidence (run receipts, board receipts, pre/post snapshots, replay proof, prove-or-retire verdicts, freshness tables, guard notes, cost inputs, gates) |
| `reports/d5/db-*.json` | the live-D1 evidence queries pasted above (breakdowns, counts, receipts incl. the publish-row filter, registry rows, refresh-age inputs, smoke rows) |
| `reports/d5/cost-per-employer.json` | the per-employer cost table and its bucket math (the markdown table is rendered from this file) |
| `reports/d5/ohshi-registry-check.txt`, `reports/d5/ohshi-corpus-overlap.json` | the read-only overlap checks |
| `reports/d5/refresh-age*.json` | the refresh-age inputs + computed distribution |
| `reports/d5/live-crosscheck.txt`, `reports/d5/live-bytes-page.txt` | the live battery + the bytes/page measurement |
| `reports/d5/publish-snapshot.txt` | the export publish transcript |
| `reports/d5/gates/` | the D1 gate chain, the test suite, the lint run |
| `reports/review-time-log.md` | the live-logged review minutes (all buckets, capture methods, reconstruction disclosure) |
| `docs/runbook.md` | the cycle run book (schedule, run procedure, receipts, prove-or-retire, failure triage) |
| `reports/deploy/` | the cloud setup + deploy evidence (URL, identity rule, smoke fetches) |
