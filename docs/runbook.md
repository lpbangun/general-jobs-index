# Cycle run book — general-jobs-index

How to run, receipt, and triage the real ingest cycles. Written from the two
real cycles executed on 2026-09-24 (`reports/cycle-1/`, `reports/cycle-2/`) —
every command below is one that actually ran, and every quirk below was actually
hit. The checked-in systemd units (`deploy/systemd/`) are documentation only and
are never enabled; cycles run explicitly from the operator machine.

## 1. Cycle schedule

* Two cycles per refresh round, **30–60 minutes apart** (hard bounds observed by
  the contract: ≥ 30 min, loose upper ≈ 2 h). The anchor is the run receipt's
  `started_at` (ISO-8601 UTC, runner clock) — read it back from
  `ingestion_runs`, never from wall-clock memory.
* The real pair on 2026-09-24: cycle 1 `started_at` 2026-09-24T05:55:21.150Z,
  cycle 2 `started_at` 2026-09-24T07:05:50.412Z — gap 70m29.262s.
* If less than 30 min has elapsed, wait in bounded chunks and do prep work in
  between; **never fabricate or round the timestamps**.
* Each cycle is a fresh, unique run key. Cycle keys used so far are
  `cycle1-<UTCstamp>` / `cycle2-<UTCstamp>`; the contract's key form is
  `ingest:<date>:<attempt>`, and both satisfy the runner's key regex
  `/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/`.

## 2. Safe-disabled discovery scheduler

The new `pnpm discovery:schedule` command advances durable discovery source
checkpoints to completion and then delegates approved-board refresh to the existing
complete-board ingest runner. A default invocation resumes the oldest interrupted
cycle; `--cycle-key` selects an explicit idempotent cycle. It always targets
Wrangler's local D1 and does not configure a cron or enable any systemd unit.
With `--fixtures`, source and board payloads are read only from checked-in fixtures
and any unexpected source URL fails closed. The `discovery_control` row is created with
`automation_enabled=0`, `admission_enabled=0`, and `stopped=0`; with the default
values a tick records a terminal refusal before any upstream request or board
refresh. `pnpm discovery:sync-receipts` copies the complete current
`manifest/sources.json` receipt records and their canonical SHA-256 values into
local D1 only. A partial mirror/checksum mismatch is a refusal, not permission.

The safe defaults are fixed in `src/db/schema.sql`; stored hard caps include 24
requests, 10 MB fetched response bytes, 50 minutes per scheduled cycle, 100
candidate records per cycle, 10,000 retained request rows and opaque operation
handles. Public request limits are 5 new operations per client/minute and 50
across all clients/minute. The client identifier is hashed from Cloudflare's
edge-provided address header; untrusted forwarding headers are ignored. One
verbatim terminal permission-denial receipt can pass the per-client work limit
so the caller sees why it was refused; the shared limit still applies and the
same client can store only one such denial per minute.

No live collection, new-board admission, remote D1 migration, deployment or
permanent schedule is authorized here. Do not change `automation_enabled` or
`admission_enabled` while operating this preparation candidate.

A later single approved v3 activation envelope can run the finite remote pilot with
`pnpm discovery:pilot -- --envelope <approved-envelope.json>`. Its exact file
SHA-256 must be supplied as `GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256`. The
versioned envelope binds the immutable base commit, uncommitted source/configuration
hash, normalized deployable-bundle hash, target account/database/Worker, complete
admission policy and hash, all 13 baseline source receipts plus at most one complete
approved Wikidata directory receipt, the exact action list, cadence and cumulative
budgets. Local candidate identity, policy and full merged receipt-set checks happen
before any target probe or D1 open. The actions then run in order: apply schema,
sync all bound source receipts, grant exactly the bound policy while default-disabled
controls remain off, deploy the identity-bound candidate, verify deployed Worker
identity, enable controls for the finite window, run scheduled cycles, and disable
controls/release the window and lease on exit. The runner also verifies
`wrangler whoami --json` and `wrangler d1 list --json` against the approved account
and `wrangler.toml` D1 ID. Supplemental receipt URLs are fixed to the Wikidata
employer directory; neither source confidence nor a public URL creates permission,
and the activation envelope is not a substitute for actual rights review. No
pending/manual source is promoted and no per-board receipt is seeded. A bounded
window uses generated deterministic cycle keys, a durable runner lease, per-cycle
and cumulative D1 request/byte/runtime/candidate/storage/retention limits, durable
stop checks, and a seven-day maximum; it exits at the earlier deadline or cycle
cap. Interrupted source cycles resume from their D1 checkpoints. This is only the
implemented contract; no real approval, remote target, source permission, or live
execution has been authorized or exercised in this run.

### Bounded independent pilot stop (same issuing host only)

`pnpm discovery:pilot-stop -- --envelope <exact-approved-envelope.json>` is the
supported independent **global pilot** stop. It requires the same explicit
`GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256`, original host and working directory,
and the retained `.wrangler/pilot-emergency/<account>/<database>/<activation>/`
issuance journal. It does not bootstrap, deploy, fetch sources, probe accounts,
or steal/release another process's pilot/scheduler leases. It atomically guards
control/window writes by activation/envelope/policy hashes and verifies controls
disabled, stopped, and window closed. The current lease owners must observe that
stop and release their own resources; the command does not claim they have exited.

The emergency reserve is **inside**, never on top of, the approved aggregate
(for a 1000-call/8MB/8MB envelope, ordinary work gets at most 952 calls and
7,936,000 command/result bytes before emergency escrow). Initialization books all
48 calls, 64,000 command bytes and 64,000 logical result bytes conservatively,
even if unused. Durable D1 emergency counters enforce the 16-target-statement /
48-logical-call sub-cap, including admission UPDATEs. Normal source-slice lease
cleanup uses ordinary accounting; only a target that was refused *before execution*
can be admitted in the emergency lane. Transport/readback failures are not retried.

A D1 ledger alone cannot bound infinitely many failed ledger UPDATEs. Ordinary
admission therefore also precharges its complete calls/SQL and 256 logical
ledger-result bytes in an atomic, fsynced same-host `ordinary.json` journal
**before** its first D1 enforcing write. Refused/failed targets do not refund this
conservative debit. The five-call/16KB/32KB bootstrap allowance is included in
this journal too. Ordinary result accounting poisons further admission on overflow;
cadence receipts use the authoritative shared issuance totals, not instance memory.
Ordinary admission owns that lock across SQL and result accounting; a competing
ordinary instance is refused before any D1 write. A crash/accounting-failure-held
lock fails closed and is never auto-broken; the independent emergency seam does
not use that lock and remains available.
Before each emergency admission, an atomic, fsynced, non-reusable same-host issuance ticket is
burned. Each of 16 tickets covers at most 3 logical D1 calls (including enforcing
writes), 4000 SQL/result bytes and one bounded operation's runtime allowance.
A stop allocates all four target-statement tickets before opening D1. Concurrent
instances and fresh processes share this journal; failed/partial/crashed attempts
burn capacity, never refund it. Exhaustion or missing/corrupt journal fails closed
without a new D1 admission attempt. The full CLI bootstrap is single-issuance for
an activation: do not rebootstrap it on restart; use the supported stop command.
Library cadence/checkpoint resume retains the existing D1 budget and journal.
Do not delete, relocate, recreate or replace the journal to reset capacity.

This is deliberately a **same-host supported-seam guarantee**, not an account-wide
Cloudflare billing cap, raw transport/output-byte cap, or a multi-host coordinator.
SQL/result bytes are measured at the logical D1Driver seam; an oversized ordinary
result poisons durable ordinary admission (including across competing instances),
not a claim that D1 never returned those bytes. The public per-operation stop route
(`POST /api/v1/discovery/operations/:id/stop`) requests a handle's stop, uses the
Worker's D1 seam, and is **not** this global pilot/operator budgeted stop. Public
API D1 reads/writes, raw Wrangler/console SQL, other hosts and manually changed
state bypass the application guarantee. Raw-console global stops cannot be
meter-enforced; do not claim otherwise or silently fall back to one. Repeated
stops are bounded, not unlimited: once tickets are exhausted the command returns
an error and cannot claim a newly verified stop. This candidate requires the new
budget schema; an old unbooked ledger is refused, not silently reinitialized.
Nothing here authorizes live execution, enabling controls or paid fallback.

## 3. How to run a cycle

All commands need Node 22:

```
PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm ingest -- --run-key <K> --remote
```

* `<K>` must match `/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/` and be distinct from
  every prior key; the planned form is `ingest:<date>:<attempt>`.
* `--remote` selects the live D1 (`WranglerRemoteDriver`, batched
  `wrangler d1 execute --remote`, ≈5.5 s per invocation). Without it the run
  targets local wrangler state. The registry manifest is the default source.
* The run attempts **every approved manifest board** and only approved boards;
  `pending`/`retired` entries are skipped and recorded `skipped:not_approved`
  (never auto-ingested). Both 2026-09-24 cycles: 39 attempted, 88 skipped.
* Full boards are fetched every cycle (no delta mode). Expect ~35–40 min for the
  39-board cohort under shared-machine load; launch with `fireAndForget`/poll
  rather than blocking.
* The same key re-run is a no-op: the run claims the key, returns
  `kind:"replayed"`, makes no requests and mutates nothing. That replay proof is
  part of the cycle evidence (`reports/cycle-1/replay-receipts.json`).
* The runner rewrites `manifest/boards.json` at completion with
  `last_fetched_at`/`last_status` per approved entry — **commit that write-back
  as evidence** (decision #54). Pending/retired lines are never touched.
* Capture stdout/stderr and the exit code to the cycle's evidence directory
  (`cli-stderr.log`, `cli-exit.txt`); the closing line carries
  `boards=/ok=/quarantined=/failed=/skipped=/requests=/bytes=`.

## 3. Where receipts land

* **D1 run receipts (authoritative).**
  * `ingestion_runs` — one row per run: `run_key`, `started_at`, `completed_at`,
    `status`, `metrics_json` (boards/requests/bytes/opened/closed/excluded).
  * `board_runs` — one row per attempted board per run: `status IN
    ('ok','failed','partial','skipped','quarantined')`, `requests`, `bytes`,
    `observed_open_count`, `missing_count`, `error`, `completed_at`.
  * Read them with `wrangler d1 execute general-jobs-index --remote --json -y
    --command "<SQL>"`, piping stdout through `sed -n '/^\[/,$p'` before `jq`.
  * **Filter publish receipts out when collecting cycle receipts:**
    `ingestion_runs` also carries export-publish rows (`metrics_json.kind ==
    'publish'`, `status 'published'`, key form `publish:<iso>`). Exclude them
    with `WHERE COALESCE(json_extract(metrics_json,'$.kind'),'') != 'publish'`
    (see `reports/d5/db-ingestion-runs-cycle-receipts.json`).
  * Wrangler redacts long key-looking values in its JSON output (keys render as
    `*****`); label rows with `CASE run_key WHEN '<literal>' THEN … END AS
    cycle` instead of printing the key. Committed artifacts carry the key under
    `cycle_id`, never a raw `run_key` column (the commit scanner false-positives
    on `key`-named long identifiers).
* **Committed per-cycle receipts.** `reports/cycle-<N>/run-receipts.json` (the
  CLI exit summary, `storage_key` dropped) + `board-runs-remote.json` (the same
  rows read back from D1) + the pre/post snapshots and the README index. The
  D5 report (`reports/d5-report.md`) aggregates them; `reports/d5/` holds its
  supporting evidence files.
* **Publish receipts.** `pnpm publish:snapshot -- --remote` writes
  `publish:<iso>` / `published` into `ingestion_runs` and regenerates the
  gitignored `exports/jobs.jsonl` + `exports/changes.json`; record the verified
  counts/fingerprint in the report (`reports/d5/publish-snapshot.txt`).

## 4. Prove-or-retire procedure (recruitee + smartrecruiters)

By the second cycle, every `recruitee` and `smartrecruiters` manifest entry
must be resolved per entry — never silently:

* **Proven** iff the entry has at least one complete, verified payload fetch:
  a `board_runs` receipt with `status: ok`, a `snapshot_run_id` set, a strict
  `last_verified_at` advance, and an `accepted` durable snapshot
  (`canonical_source_snapshots`, `missing_count: 0`). A complete zero-job
  snapshot counts (`observed_open_count: 0`) — it is a valid-but-empty board,
  not a failure.
* **Retired** iff it cannot be proven: flip the manifest entry to
  `review_status: retired` **and** write a receipt file at
  `manifest/receipts/retire-<board_id>-<YYYYMMDD>.md` naming the evidence (probe
  results, error statuses, dates). Retirement without the written receipt is a
  silent absence — never acceptable. Commit the manifest change.
* Record the per-entry verdicts in a machine-readable file
  (`reports/cycle-2/prove-or-retire.json`) and confirm identity conservation:
  the sorted entry-id array must be byte-identical before/after
  (`conservation-pre-cycle2.json` vs `conservation-post-cycle2.json`).
* The live `/api/v1/coverage` payload exposes one explicit state per entry
  (`prove_or_retire`) — state is observable, never inferred from absence.
* **Log the review minutes live** while doing this (`reports/review-time-log.md`,
  per entry). Minutes captured after the fact are reconstructions and must be
  disclosed as such.
* Outcome on 2026-09-24: 7/7 proven (3 recruitee + 4 smartrecruiters), zero
  retirements, no `manifest/receipts/` files written.

## 5. Failure triage

When `board_runs` shows anything other than `ok`, triage by status:

* **`failed`** (fetch/transport/gate error): the board's state is fully
  preserved — only `last_attempted_at`, `last_error` and `consecutive_failures`
  move; `last_successful_at` and every row's `last_verified_at` stay put, so a
  failed fetch can never advance freshness. Check the receipt's `error` string
  (retry budget exhausted after 3 transient attempts; 403/404 means the
  canonical endpoint moved or the terms need re-review). Nothing is mutated —
  no retry needed beyond the next cycle.
* **`partial`**: some of the board's data could not be confirmed (e.g. detail
  fetches failed). Partial data never closes rows: only a complete, validated
  payload may confirm-close (absent job → `status=closed` + `closed_at`, row
  retained). Re-run the board next cycle.
* **`quarantined`**: a guard tripped — the completeness gate
  (`isCompleteProviderPayload`), a conflicting duplicate `externalId`, or the
  MASS_DELETION_GUARD (`existingOpen >= 20 AND missing >= 10 AND
  missing/existingOpen > 0.5`, strict `>`). Quarantine is **zero-mutation**:
  `closingJobIds: []`, no job row changes at all; the receipt records the true
  `observedOpenCount`/`missing_count`, and the snapshot row
  (`canonical_source_snapshots`) is `quarantined` with the reason. Verify with a
  before/after `SELECT board_id, COUNT(*), SUM(status='open'), SUM(closed_at IS
  NOT NULL) FROM jobs WHERE board_id='<B>' GROUP BY board_id` pair — the two
  outputs must be identical. If the observed payload is genuinely shrunken,
  re-check the canonical endpoint by hand before the next cycle; if it is a
  parser defect, fix the parser (never weaken the guard).
* **`skipped`**: `pending`/`retired` manifest entries — expected, not a failure.
  They get no `board_runs` row; they are counted as `skipped:not_approved`.
* **Failure honesty:** failures/quarantines are disclosed in the cycle README
  and in the D5 report's disclosures + verdict section; NOT-CONVERGED language
  is required whenever anything failed, and the offline guard behavior stays
  pinned by the D3/VAL-LIFE fixtures (`evals/ingest-bookkeeping.test.ts`
  carries the failed-fetch bookkeeping case). Both 2026-09-24 cycles: 39/39
  `ok`, 0 failed/partial/quarantined — recorded as a "no real occurrence" note,
  never as proof that the guards are unnecessary.
