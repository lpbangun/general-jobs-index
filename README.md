# general-jobs-index

An independent, hiring-signal-first index of US-eligible job postings. Boards are discovered from
cleared indexes and datasets whose leads carry hiring evidence, permission-reviewed into
`manifest/boards.json`, ingested in full into Cloudflare D1, and served through a read-only
Cloudflare Worker API (no query-time crawling).

## Final state (2026-09-24)

What was built, end to end:

- **Hiring-signal cohort.** A 46-employer signal cohort, of which 39 have canonical boards with
  complete permission receipts in `manifest/boards.json` (39 `approved`, 88 `pending` — pending
  entries stay listed, never silently absent). The shortfall is evidence-backed and declared,
  never guessed: 9 approved slots below the frozen 48-entry target (structured 5, personio 4),
  recorded per the 2026-09-24 user-authorized amendment in
  `reports/discovery/cohort-shortfall.json`.
- **Manifest + permission receipts.** `manifest/boards.json` holds the 39 approved boards (the
  ingest set) plus the prove-or-retire receipts under `manifest/receipts/`;
  `pnpm manifest:validate` checks schema and receipts. A `pending` or `retired` board is never
  auto-ingested.
- **Full-board ingest — 2 real cycles** over the whole 39-board manifest (network access was
  authorized for these two runs only; everything else is offline on fixtures):
  - cycle 1 — key `cycle1-20260924T055508Z`, 2026-09-24 05:55→06:31 UTC — 2,342 verified / 2,250 opened / 0 closed
  - cycle 2 — key `cycle2-20260924T070543Z`, 2026-09-24 07:05→07:39 UTC — 2,342 verified / 0 opened / 0 closed
  - both cycles: 39/39 boards `ok`, zero failed/partial/quarantined boards, zero retirements,
    strict timestamped freshness advance on every board; start-to-start gap 70m29s (inside the
    ≥30 min / ≤~2 h bounds). Live corpus after cycle 2: **2,342 jobs / 2,342 changes** (plus
    2,342 `job_observations`).
- **Compact read API.** 5 routes — `GET /api/v1/search`, `GET /api/v1/jobs/:id`,
  `GET /api/v1/changes`, `GET /api/v1/coverage`, `GET /llms.txt` — on the `gji.v1` envelope with
  strong per-representation `ETag`s and `If-None-Match` → 304. Live at
  `https://general-jobs-index.lpbangun.workers.dev`, backed by the remote D1 database
  `general-jobs-index` (id `c91f7a0a-9609-4f74-b65a-a0a3c1f8ebe1`). No query-time crawling:
  `src/serve/` never fetches.
- **Atomic snapshot publishing + exports.** `pnpm publish:snapshot` (mechanism below) published
  `exports/jobs.jsonl` (2,342 lines) and `exports/changes.json` (2,342 entries) from the live D1
  snapshot via the build → verify → rename publish.
- **Frozen D1–D6 checks.** All ran against the frozen acceptance surface;
  `reports/d5-report.md` is the honest D5 evidence report and is deliberately **NOT CONVERGED**
  where reality did not reach the frozen targets (39 of 48 cohort slots with the declared
  shortfall of 9; one review-minutes component reconstructed and disclosed) — it reports what did
  not converge instead of smoothing it over. Everything else in D5 scope converged.
- **Consumer adapter.** The Jobsss `generalindex` consumer adapter lives in
  `/home/logani/projects/jobsss` (separate repository): it consumes only the capped
  `GET /api/v1/search` slice of this API with CC BY 4.0 attribution and never mirrors the
  published bulk exports.

## Layout

```
src/lib/        ported core: ATS adapters, normalization, retry/pace, idempotency, guards
src/db/         schema of record + D1 driver seam (miniflare local | wrangler remote)
src/ingest/     one ingest cycle: manifest -> fetch -> completeness gate -> plan -> persist
src/serve/      Cloudflare Worker read API (search, job detail, changes, coverage, llms.txt)
src/publish/    atomic export publisher (exports/jobs.jsonl, exports/changes.json)
manifest/       employer registry (boards.json: 39 approved + 88 pending) + receipts/ for prove-or-retire decisions
fixtures/       offline fixture data (fetch jail: tests never touch the network)
evals/          golden-query evaluation gate (pnpm eval): evals/golden-queries.json + evals/run.ts
exports/        generated published snapshots
reports/        evidence: d5-report.md, cycle-1/, cycle-2/, d5/, deploy/, discovery/, upstream/
deploy/systemd/ checked-in scheduled-unit documentation (never enabled by this repo)
scripts/        repo invariant checks (pnpm lint)
tests/          node:test suites (offline)
```

## Setup and required environment

Node 22 is required (`.nvmrc`); use the nvm prefix on every command.

```sh
PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm install
```

Required environment:

- **Node 22 + pnpm** — every command below runs with the prefix
  `PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH` (or an equivalent Node 22 on PATH).
  `pnpm install` is the only setup-time network step; tests, evals, lint and build then run
  offline.
- **Cloudflare account + `wrangler login`** (or `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`)
  — needed for deploy, remote D1 access and the real ingest cycles. The D1 database is
  `general-jobs-index`, id `c91f7a0a-9609-4f74-b65a-a0a3c1f8ebe1` (retained, never deleted).
- Local development (`pnpm dev:serve`, `pnpm test`, `pnpm eval`) needs no Cloudflare account —
  local D1 comes from miniflare.

## Gates

The nine canonical commands (each with the Node 22 PATH prefix):

| script | what it runs |
|---|---|
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm eval` | golden-query evaluation (`evals/run.ts`) |
| `pnpm build` | `wrangler deploy --dry-run` — bundles only, publishes nothing |
| `pnpm test` | `node:test` offline suite (concurrency capped at 2) |
| `pnpm lint` | repo invariants (`scripts/check-invariants.mjs`) |
| `pnpm dev:serve` | local Worker on port 8787 |
| `pnpm ingest` | one ingest cycle against the manifest |
| `pnpm publish:snapshot` | build/verify/rename publish of `exports/` |
| `pnpm manifest:validate` | manifest schema + permission-receipt checks |

## Run

```sh
export PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH

pnpm dev:serve                        # read API on http://localhost:8787 (Ctrl-C to stop)
curl -s "http://localhost:8787/api/v1/search?limit=1" | jq

pnpm ingest -- --run-key "cycle-$(date -u +%Y%m%dT%H%M%SZ)" --fixtures   # one cycle, offline fixtures
pnpm manifest:validate                # manifest schema + permission receipts
pnpm publish:snapshot                 # build -> verify -> rename exports/
```

Every cycle takes a run key matching `/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/`;
re-running the same key replays the stored response instead of fetching again.

## Published exports

`pnpm publish:snapshot` builds `snapshot/jobs.next.json` from D1, verifies row
counts and the content fingerprint, renames it to `snapshot/jobs.json` (the only
atomic step), and regenerates both export files from that live snapshot. A
verification failure aborts before the rename, so the previous exports keep
serving byte-identically.

- `exports/jobs.jsonl` — pure NDJSON, one job per line, 0 lines when the index is
  empty. Rows carry the provenance sextet (`provider`, `board_id`,
  `canonical_url`, `evidence_url`, `parser_version`, `snapshot_run_id`) plus
  `last_verified_at` and, for confirmed closes, `status`/`closed_at`. Rows from
  `redistribution: "metadata_only"` boards omit `description` entirely; public
  JSON is not redistribution permission.
- `exports/changes.json` — `{meta, changes}` where
  `meta = {generated_at, snapshot_run_id, snapshot_fingerprint, counts, license}`
  and `changes` is ordered `(occurred_at, id)`. `meta.license.scope` carries the
  DATA-LICENSE line verbatim.
- Re-publishing with no intervening ingest keeps counts, fingerprint and both
  files byte-identical apart from `meta.generated_at` / `snapshot_run_id`.

Publishing is offline and read-only against D1 (the one write is its own
`ingestion_runs` receipt row); it never fetches and never crawls.

## Tests and lint

`pnpm test` runs the whole offline suite (the fetch-thrower jail is installed
for the run — nothing touches the network), and
`pnpm exec tsx --test evals/*.test.ts` runs the eval gate's `node:test` leg
(the same frozen queries and invariant pins). `pnpm lint` enforces four repo
invariants: the exact ported header line on every `src/lib/*.ts`, the
forbidden-host literal only in `tests/fixtures/forbidden-hosts.json`, no
forbidden-tech tokens under `src/`, and no secret patterns. Repo-local rules
for contributors live in `AGENTS.md`.

## Evidence

Where the mission evidence lives (all committed):

- `reports/d5-report.md` — the D5 evidence report: the two real cycles, the live cross-check, and
  the honest **NOT CONVERGED** verdict on the cohort target and one review-minutes component.
- `reports/cycle-1/` — cycle 1 run receipts, board-level results, pre/post counts, freshness and
  replay receipts.
- `reports/cycle-2/` — cycle 2 equivalents plus the prove-or-retire snapshots and the
  conservation/freshness proofs.
- `reports/deploy/` — deploy transcripts, live verification (incl. ETag/304 and error-envelope
  checks) and the deploy identity rules.
- `reports/discovery/cohort-shortfall.json` — the evidence-backed declared cohort shortfall
  (structured 5 / personio 4) per the 2026-09-24 user-authorized amendment (surrounding files in
  `reports/discovery/` hold the cohort research and curation record).
- `reports/upstream/` — provenance evidence for the MIT-ported oh-shi core.

Raw D5 transcripts are under `reports/d5/`; the cycle run book is `docs/runbook.md`.

## Scheduling

`deploy/systemd/general-jobs-index.{service,timer}` are checked in **as
documentation and are never enabled** — see `deploy/systemd/README.md`. Real
cycles are run explicitly by an operator; this repository never installs,
enables or starts a timer.

## Licensing

- `LICENSE` — MIT for this repository's code, copied verbatim from the ported upstream project
  (`/home/logani/projects/oh-shi` @ `fd0b8cc`). Ported files keep the header
  `// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.`
- `DATA-LICENSE` — project-owned material only. Third-party job descriptions and other source
  material are not relicensed; those rights stay with their owners. Public JSON is not
  redistribution permission — each board's `redistribution` field is the only grant.

## House rules

- Offline by default: tests, evals and builds run without network access; fixture data only.
- Never auto-ingest a `pending` or `retired` manifest board.
- No secrets in code, fixtures, logs, or commits.
- Never force-push or rewrite published history: history stays linear on `main`,
  corrections are new commits. This is a written process rule only — there is no
  monitoring subsystem enforcing it.
