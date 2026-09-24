# Cycle 2 evidence (cycle id `cycle2-20260924T070543Z`)

REAL ingest cycle 2 against the **approved cohort** (39 boards — the user-amended
acceptance of 2026-09-24; the frozen 48-entry `contract_target` is not a fetch
count) via the `WranglerRemoteDriver` (batched `wrangler d1 execute --remote`).
This is the second of the two real scheduled cycles (D5) and the cycle that
executes **prove-or-retire per-entry** for the recruitee/smartrecruiters
entries (decision #38).

## Headline numbers (from the D1 run receipt, not a re-count)

| what | value |
|---|---|
| cycle id | `cycle2-20260924T070543Z` (matches `/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/`) |
| `started_at` | 2026-09-24T07:05:50.412Z (run receipt `started_at` — decision #55) |
| `completed_at` | 2026-09-24T07:39:47.436Z |
| wall clock | 33m57s (39 boards, remote driver) |
| boards attempted | 39 (approved) — **39 ok, 0 failed, 0 partial, 0 quarantined** |
| skipped | 88 (`skipped:not_approved`; pending entries — never fetched, no `board_runs` rows) |
| HTTP requests | 1,068 |
| bytes | 63,366,215 (~63.4 MB) |
| verified / opened / closed | 2,342 / 0 / 0 (the whole cohort re-verified; the posting set is stable — no new opens, no closures) |
| `excluded_non_us` | 2,280 postings refused by the ported US gate across 21 boards (receipted, never silent) |

The CLI summary (`run-receipts.json`) carries the same document with
`storage_key` omitted (a 64-hex phase digest, not evidence — the raw CLI capture
is dropped rather than committed, per the documented scanner rule) and the
run key carried under `cycle_id` (the committed-artifact convention; the D1
column is `run_key`). `cli-stderr.log` carries the per-board progress lines and
the closing line
(`cycle <cycle2> success: boards=39 ok=39 quarantined=0 failed=0 skipped=88 requests=1068 bytes=63366215`)
— the key literal is shown as `<cycle2>` there (the scanner flags `key`-named
long identifiers; the literal itself lives in `run-key.txt`, the receipt's
`cycle_id` and the live D1 column). `cli-exit.txt` records `EXIT=0`.

Wrangler redacts long key-looking values in its JSON output, so every D1
evidence query below labels rows with a `CASE run_key WHEN '<literal>' …` prefix
instead of re-printing the key; the literals are the committed `run-key.txt`
(cycle 2) and `reports/cycle-1/run-key.txt` (cycle 1).

## Cycle spacing (VAL-CYC-014, decision #55)

Both cycle-start timestamps come from the `ingestion_runs` run receipts
(`ingestion-runs.json`, re-read from live D1 with the keys labelled):

| cycle | `started_at` | `completed_at` | status |
|---|---|---|---|
| cycle 1 | 2026-09-24T05:55:21.150Z | 2026-09-24T06:31:14.848Z | success |
| cycle 2 | 2026-09-24T07:05:50.412Z | 2026-09-24T07:39:47.436Z | success |

**Start-to-start gap: 70m29.262s (1h10m29s)** — ≥ 30 min and ≤ ~2h, inside the
validator bounds. Session wall-clock captures: `pre-cycle-at.txt` (07:04:54Z,
baseline capture) and `cycle-start-at.txt` (07:05:43Z, launch). The two
`deploy-smoke-*` rows in the same table (04:55Z failed, 05:09Z success) are the
deploy-time smoke fetches disclosed in `reports/deploy/README.md` §5 — they are
not cycles and are not part of the gap.

## Fresh runKey, full-board scope (VAL-CYC-015, decision #52)

`run-key.txt` holds `cycle2-20260924T070543Z` — regex-valid and ≠ cycle 1's key
(`reports/cycle-1/run-key.txt`). The attempt list covers the full approved set:
39 `board_runs` rows (`board-runs-remote.json`), one per approved manifest entry,
zero missed boards. Whole-board payloads: every receipt carries the full board's
`observed_open_count` (e.g. NationalVision1 856, Lakeshore 123, Experian 35,
bestlogisticsgroup 7 — not single-vacancy fetches) and the two zero-yield
recruitee boards receipt `ok` with `observed_open_count: 0` plus their
`excluded_non_us` counts (52 / 56) rather than being skipped.

## Prove-or-retire, PER-ENTRY (VAL-CYC-016/017 + VAL-MAN-039/040, decision #38)

**Executed per entry; outcome: 7/7 proven — no retirement, no silent absence.**
`prove-or-retire.json` is the per-entry verdict file; every entry is `proven`
because each has a complete, verified payload fetch in **both** cycles
(`status: ok` = completeness gate passed, `snapshot_run_id` set,
`last_verified_at` advanced), and each cycle-2 fetch also has an `accepted`
durable snapshot receipt with `missing_count: 0`
(`por-snapshots-cycle2.json`). The two zero-job recruitee boards are complete
zero-job snapshots (`observed_open_count: 0`) — explicitly counted by the rule.

| entry | provider | cycle-1 receipt | cycle-2 receipt | cycle-2 snapshot | verdict |
|---|---|---|---|---|---|
| `Experian` | smartrecruiters | ok, 39 req, 35 open | ok, 39 req, 35 open | accepted, missing 0 | **proven** |
| `Lakeshore` | smartrecruiters | ok, 125 req, 123 open | ok, 125 req, 123 open | accepted, missing 0 | **proven** |
| `MotelOne` | smartrecruiters | ok, 4 req, 2 open | ok, 4 req, 2 open | accepted, missing 0 | **proven** |
| `NationalVision1` | smartrecruiters | ok, 865 req, 856 open | ok, 865 req, 856 open | accepted, missing 0 | **proven** |
| `bestlogisticsgroup` | recruitee | ok, 1 req, 7 open | ok, 1 req, 7 open | accepted, missing 0 | **proven** |
| `odysseyhotelgroup` | recruitee | ok, 1 req, 0 open (52 non-US refused) | ok, 1 req, 0 open (52 refused) | accepted, missing 0 | **proven** (zero-job complete snapshot) |
| `thehospitalityrecruiters` | recruitee | ok, 1 req, 0 open (56 refused) | ok, 1 req, 0 open (56 refused) | accepted, missing 0 | **proven** (zero-job complete snapshot) |

Evidence files: `por-receipts-cycle2.json` (cycle-2 `board_runs` receipts),
`reports/cycle-1/run-receipts.json` (cycle-1 receipts), `por-snapshots-cycle2.json`
(accepted durable snapshots from `canonical_source_snapshots`).

* **Identity conservation (VAL-MAN-040):** the sorted recruitee+smartrecruiters
  board-id array is byte-identical at the pre-cycle-2 and post-cycle-2
  checkpoints (`conservation-pre-cycle2.json` vs `conservation-post-cycle2.json`,
  `diff` exit 0) — the same 7 identities that cycle 1 recorded. No entry was
  deleted, renamed or silently dropped; none flipped `retired` (no retirement
  receipt is needed, and none was written).
* **Visibility (VAL-MAN-039):** the live coverage payload reports one explicit
  state per entry — all 7 `proven` (`coverage-live.json`) — and the manifest
  carries the same 7 entries as `approved` with `last_status: ok`
  (`checkpoint-crosscheck.json` projects manifest ↔ registry ↔ coverage side by
  side: approved counts 39/39/39, POR states identical). State is observable,
  never inferred from absence.

## Freshness proof (VAL-CYC-018, decision #55)

`freshness-c1-c2.json` pairs the c1 (`MAX(last_verified_at)` after cycle 1) and
c2 values for **every board with job rows — 37/37, no sample, no cherry-picking**
(rule: all successfully-fetched boards are compared; the 2 zero-job recruitee
boards have no `jobs` rows and are covered by the registry rows below).

* The c1 side is `reports/cycle-1/post-cycle-jobs-by-board.json` (committed with
  cycle 1); the pre-cycle-2 capture (`pre-cycle-jobs-by-board.json`) is identical
  for all 37 boards (0 mismatches — cross-checked in the freshness build).
* **All 37 boards strictly advanced; 0 non-advancing** (`advanced: true` on every
  row, e.g. Experian 06:21:36.168Z → 07:28:47.661Z, LatchBio 06:01:20.211Z →
  07:10:02.855Z, bestlogisticsgroup 06:30:20.766Z → 07:38:40.558Z). `jobs` count
  2,342 unchanged; `MAX(last_verified_at)` moved 06:30:20.766Z → 07:38:40.558Z.
* **Per-job samples** (`per-job-freshness-pairs.json`, 3 jobs across 3 provider
  families, deterministic `ROW_NUMBER` pick — the c1 value is the board's
  uniform timestamp, proven uniform by `MIN == MAX` on every board in both
  snapshots): Experian job 06:21:36.168Z → 07:28:47.661Z; bestlogisticsgroup job
  06:30:20.766Z → 07:38:40.558Z; relativity job 05:56:32.080Z → 07:06:25.717Z —
  all strictly advancing.
* **Zero-job boards** (no `jobs` rows to sample): registry `last_successful_at`
  advanced — `odysseyhotelgroup` 06:30:39.425Z → 07:38:59.424Z,
  `thehospitalityrecruiters` 06:30:57.939Z → 07:39:21.939Z
  (`post-cycle-board-sources.json` vs the cycle-1 registry artifact).
* No board is excluded as failed/quarantined because none failed or was
  quarantined; the exclusion clause is vacuous this cycle (stated, not silently
  applied).

This is timestamped advance from run receipts and row timestamps — not cron
config, not a schedule, not headline totals.

## Remote D4 leg (VAL-CYC-019, decision #45)

| check | result |
|---|---|
| `jq '[.[] \| select(.review_status=="approved")] \| length' manifest/boards.json` | **39** (`manifest-approved-count.txt`) |
| `SELECT COUNT(DISTINCT board_id) AS db_boards FROM board_sources` (remote) | **39** (`post-db-boards.json`) |
| `SELECT COUNT(DISTINCT board_id) AS job_boards FROM jobs` (remote) | **37** (`post-job-boards.json`) — subset |
| jobs board_ids outside the registry set | **0** (`post-job-boards-subset.json`) |
| live `GET /api/v1/coverage` `.data.distinct_boards` | **39** (`coverage-live.json`) |

The approved-cohort size is 39 (the 2026-09-24 user amendment); the 37 job
boards are the approved set minus the two zero-job recruitee boards — zero-job
boards are listed honestly here, not folded away.

## Real guards (VAL-CYC-020/021)

* **No quarantine occurred in cycle 2**: `board_runs` for the cycle is 39× `ok`
  (`guard-status-counts.json`), `canonical_source_snapshots` for the cycle is 39×
  `accepted`, 0× `quarantined` (`guard-snapshot-status.json`,
  `guard-quarantine-count.json`). Honest note: **no real quarantine — the
  zero-job-mutation quarantine behavior is carried by the D3/VAL-LIFE offline
  fixtures**; there is no real before/after quarantine pair to paste because the
  event did not occur.
* **No failed/partial fetch occurred** (39/39 `ok`, `error: null` on every
  receipt), so no row could be auto-closed by a non-complete payload. Closure
  state is nonetheless pasted before and after: `closed` is 0 on every board in
  both `pre-cycle-jobs-by-board.json` and `post-cycle-jobs-by-board.json`, and
  the live total is `SUM(closed_at IS NOT NULL) = 0` (`post-closure-total.json`).
  Failed/partial-fetch honesty is carried by `evals/ingest-bookkeeping.test.ts`
  (offline).

## Write-back (VAL-MAN-041, decision #54)

The cycle rewrote `manifest/boards.json` at completion: exactly **39 changed
lines** — one `last_fetched_at` per approved entry (all ≥ the 07:05:50.412Z
cycle start, e.g. aiuc 07:05:56.357Z … thehospitalityrecruiters 07:39:21.939Z)
with `last_status` unchanged at `ok`; **zero** pending/retired lines touched
(diff inspection: no changed line outside `last_fetched_at`/`last_status`). The
pre-cycle manifest sha256 is `pre-cycle-manifest.sha256`; the write-back is
committed with this feature.

## Geography honesty

Stored rows carry an explicit `geography_status` label
(`post-cycle-geography-status.json`): `us_location` 2,089 · `remote_us` 200 ·
`remote_unspecified_global` 53 = **2,342 rows = the live `jobs` count** — the
same distribution as cycle 1 (the set is stable). The ported `isUsEligible`
refusals are counted per board in the receipts (2,280 this cycle across 21
boards).

## Rate limits and attempts (VAL-CYC-009 continuation)

* All 6 workable boards made exactly **1 request each** again (pacing gate
  honored — same six board ids as cycle 1).
* **No 429/Retry-After event in cycle 2**: zero `retry`/`429`/`error` lines in
  `cli-stderr.log`; every receipt has `error: null`.
* Request-count spread matches cycle 1 (workable/recruitee/ashby/greenhouse/lever
  1 each; smartrecruiters 4–865 — the expensive family).

## Cost accounting input (cycle 2 half)

`cost-inputs.json` mirrors the cycle-1 shape: `cycle_id`, both timestamps, and
per-employer `{board_id, provider, employer, requests, bytes, status,
completed_at}` for all 39 boards (totals reconcile to the run receipt: 1,068
requests / 63,366,215 bytes). Review minutes for the cycle-2 ops are logged live
in `reports/review-time-log.md` (M3 section).

## Files

| file | what it is |
|---|---|
| `run-key.txt` | the cycle-2 key literal |
| `cli-stderr.log`, `cli-exit.txt` | raw CLI transcript (exit 0) |
| `run-receipts.json` | the CLI exit summary, `storage_key` omitted, key carried as `cycle_id` |
| `board-runs-remote.json` | the same receipts read back from live D1 (`board_runs`) |
| `ingestion-runs.json` | run-level rows (`ingestion_runs`), keys labelled |
| `pre-cycle-*`, `cycle-start-at.txt`, `pre-cycle-at.txt` | the pre-cycle-2 baseline (counts, per-board rows, registry, manifest sha256, wall-clock) |
| `post-cycle-*`, `post-db-boards.json`, `post-job-boards*.json` | post-cycle state (counts, per-board rows, 127-row registry, D4 leg) |
| `conservation-{pre,post}-cycle2.json` | the 7-identity conservation arrays (VAL-MAN-040) |
| `prove-or-retire.json` | per-entry verdicts with both cycles' receipts + snapshots |
| `por-receipts-cycle2.json`, `por-snapshots-cycle2.json` | the 7 entries' cycle-2 receipts and accepted snapshots |
| `freshness-c1-c2.json`, `per-job-freshness-pairs.json`, `per-job-samples.json` | the c1→c2 freshness proof |
| `guard-*.json`, `post-closure-total.json` | quarantine/closure guard evidence |
| `coverage-live.json`, `checkpoint-crosscheck.json`, `manifest-approved-count.txt` | live coverage + manifest/registry/coverage cross-check |
| `cost-inputs.json` | per-employer request/byte accounting for the D5 cost table |

## Handoff notes for `cycle-report-d5`

* Both real cycles are done: cycle 1 (`reports/cycle-1/`, started
  2026-09-24T05:55:21.150Z) and cycle 2 (here, started 2026-09-24T07:05:50.412Z),
  gap 70m29.262s.
* Prove-or-retire is closed: 7/7 proven, 0 retirements, conservation arrays
  identical. The D5 report should state this rather than re-derive it.
* Live coverage currently reports `deployed_sha` `cc76afa…` (the deploy from the
  M3 setup feature) while HEAD has moved with later commits — the D5 feature
  should re-run `pnpm deploy:worker` **after its last commit** so the live
  `deployed_sha` equals HEAD again (the rule is documented in
  `reports/deploy/README.md` §3). The D1 data behind coverage is current either
  way (both cycles wrote to the live database).
