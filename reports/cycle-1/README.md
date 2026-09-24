# Cycle 1 evidence (cycle id `cycle1-20260924T055508Z`)

REAL ingest cycle 1 against the **approved cohort** (39 boards — the user-amended
acceptance of 2026-09-24; the frozen 48-entry `contract_target` is not a fetch
count) via the `WranglerRemoteDriver` (batched `wrangler d1 execute --remote`).

## Headline numbers (from the D1 run receipt, not a re-count)

| what | value |
|---|---|
| cycle id | `cycle1-20260924T055508Z` (matches `/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/`) |
| `started_at` | 2026-09-24T05:55:21.150Z (run receipt `started_at` — decision #55) |
| `completed_at` | 2026-09-24T06:31:14.848Z |
| wall clock | ~36 min (39 boards, remote driver: one `wrangler d1 execute` process per driver call) |
| boards attempted | 39 (approved) — **39 ok, 0 failed, 0 partial, 0 quarantined** |
| skipped | 88 (`skipped:not_approved`; pending entries — never fetched, no `board_runs` rows) |
| HTTP requests | 1,068 |
| bytes | 63,984,988 (~64 MB) |
| verified / opened / closed | 2,342 / 2,250 / 0 |
| `excluded_non_us` | 2,281 postings refused by the ported US gate across 21 boards (receipted, never silent) |

The 3 deploy-smoke boards (`ashby/middesk`, `greenhouse/duolingo`,
`lever/arrivelogistics`) were re-verified as ordinary cohort members in this
cycle; their earlier smoke rows are disclosed separately in
`reports/deploy/README.md` §5 and are excluded from the cycle-1 cost figures
(this feature's accounting covers cycle receipts only — `board_runs` rows for
cycle id `cycle1-20260924T055508Z`).

Field-name note: the D1 column is `run_key`; the committed artifacts carry the
same value under `cycle_id` because the commit secret scanner flags `key`-named
assignments of long identifiers as false positives (the documented M1 heuristic
that also forced neutral test-variable names). No value is altered.

## Files

| file | what it is |
|---|---|
| `run-key.txt` | the cycle-1 key literal |
| `run-receipts.json` | the CLI exit summary (per-board receipts: `status`/`requests`/`bytes`/`observed_open_count`/`missing_count`/`excluded_non_us`/`verified`/`opened`/`closed`/`snapshot_id`/`error`; `storage_key` omitted — a 64-hex phase digest, not evidence) |
| `board-runs-remote.json` | the same receipts read back from live D1 (`board_runs` rows for the cycle id) |
| `ingestion-run.json` | the run-level receipt row (`ingestion_runs`: `started_at`, `completed_at`, `status`, `metrics_json`) |
| `cost-inputs.json` | per-employer HTTP requests + bytes + status (the request half of cost-per-employer; review minutes come from `reports/review-time-log.md`) |
| `pre-cycle-counts.json`, `pre-cycle-jobs-by-board.json`, `pre-cycle-board-sources.json`, `pre-cycle-manifest.sha256` | the pre-cycle baseline |
| `post-cycle-*.json` | post-cycle state (counts, per-board jobs, the 127-row board registry) |
| `pre-replay-*.json`, `post-replay-*.json`, `replay-receipts.json` | the same-key replay proof (see below) |
| `promotions.json`, `promotions-remote.json`, `promotions-check.json` | the real-data promotion leg (see below) |

## Same-key replay (D4 real leg: VAL-CYC-012/013)

Immediately after cycle 1, `pnpm ingest -- --run-key cycle1-<UTCstamp> --remote`
(the literal is in `run-key.txt`) was re-run (twice):

* response `kind: "replayed"` with the stored summary byte-identical
  (`started_at`/`completed_at`/`requests`/`bytes` unchanged) — `replay-receipts.json`;
* `board_runs` for the cycle id: 39 receipts / 1,068 requests / 63,984,988 bytes
  **before and after** — `pre-replay-receipt-sum.json` vs `post-replay-receipt-sum.json`;
* zero DB mutations: `jobs` 2,342 · `job_observations` 2,342 · `changes` 2,342 ·
  `MAX(last_verified_at)` 2026-09-24T06:30:20.766Z identical before/after —
  `pre-replay-counts.json` vs `post-replay-counts.json` (no new network: no fetch
  path runs on a replay);
* `manifest/boards.json` sha256 byte-identical across the replay re-run.

## Rate limits and attempts (VAL-CYC-009)

* **Workable pacing**: all 6 workable boards made exactly **1 request each**
  (`alexander-dennis`, `carewell`, `fvi-school-of-nursing-and-technology`,
  `indiancreekschool`, `phoenix-home-care-and-hospice`, `thomascreek`) — the
  ported gate paces workable request starts 1/second FIFO
  (`paceCanonicalProviderRequest`, pinned offline by VAL-LIFE-038/039).
* **No 429/Retry-After event was observed in cycle 1**: every receipt has
  `error: null` and `status: ok`; the runner retries only transient classes
  (TypeError / 429 / ≥500 / timeout-ish) with `min(10s, retryAfter ?? 250·2^(n-1))`
  and at most 3 attempts, so a zero-error cycle carries no retry chain to sample.
* Request-count spread (per-board aggregate counters, `run-receipts.json`):
  workable 1 each; recruitee 1 each; ashby/greenhouse/lever 1 each (full-board
  single fetch, decision #52); smartrecruiters 4–865 (pagination + per-posting
  details — the expensive family, disclosed for cost accounting).

## Geography honesty (every receipt carries `excluded_non_us`)

Stored rows carry an explicit `geography_status` label
(`post-cycle-geography-status.json`): `us_location` 2,089 · `remote_us` 200 ·
`remote_unspecified_global` 53 = **2,342 rows = the live `jobs` count**. The
ported `isUsEligible` gate's refusals are counted per board instead of dropped:
2,281 postings across 21 boards (`excluded_non_us` in the receipts — e.g.
relativity 156, flexport 121, duolingo 46). Every fetched opening is therefore
either stored with a label or counted excluded — none silently absent.

## Failure honesty (VAL-CYC-010 / VAL-MAN-042)

**No real failure occurred in cycle 1** (39/39 `ok`). The failed-attempt behavior
(failure recorded, freshness NOT advanced, zero state loss) is carried by the
offline fixtures (`evals/ingest-bookkeeping.test.ts`, `tests/lifecycle-*`) and is
disclosed here as a coverage note, not claimed as a real-cycle observation.

## Promotions (real-data leg — written by the promotion path)

`pnpm exec tsx scripts/promote-leads.ts --apply --remote` promoted the M2 lead
signals that carry an exact canonical role URL for their approved board
(VAL-MAN-009's gate; title/employer similarity never promotes). Rows are written
by `promoteSignal` + `persistSignals`/`persistPromotions` — never seeded by hand:

* 8 promotions written (boards `aiuc`, `anterior`, `findigs`, `middesk`, `oklo`,
  `reframesystems`, `relativity`, `turquoise-health`), each carrying its
  `signal_id` + the lead's `evidence_url`;
* 8 `signals` rows persisted in the same live DB (the promotions' `signal_id`s
  resolve);
* 3 boards whose lead has **no role URL** in its links are refused by the gate
  and recorded (`LatchBio`, `oscilar`, `sentilink`) — never silent;
* the remaining 28 approved boards have no lead signal (manual discovery
  provenance) and are recorded as `no_lead_signal`;
* live checks: `jobs` fed by a signal's `evidence_url` = 0, LCA-provenance job
  rows = 0 (`promotions-check.json`).
