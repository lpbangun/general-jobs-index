# general-jobs-index

An independent, hiring-signal-first index of US-eligible job postings. Boards are discovered from
cleared indexes and datasets whose leads carry hiring evidence, permission-reviewed into
`manifest/boards.json`, ingested in full into Cloudflare D1, and served through a
Cloudflare Worker API (search/status reads never crawl). A bounded discovery-request ledger,
server-rendered search page, thin CLI and stdio MCP adapter share the same HTTP contract.
Live discovery, automatic net-new admission and scheduling remain safe-disabled until a
separately approved activation envelope is installed; preparation does not deploy or mutate live D1.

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
- **Agent-first HTTP surface.** Search/detail/changes/coverage/`llms.txt`, a measured
  server-rendered `/` search page, and bounded discovery request/status/results/stop routes use
  the `gji.v1` envelope with strong per-representation `ETag`s and `If-None-Match` → 304. Routes
  and caller-mapped structured criteria are documented in `llms.txt`. Search/status reads never
  trigger upstream work. The public Worker is live at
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

## US jobs router (in development, not deployed)

A second, separate part of this repository: a free router that a person's own agent uses to find US jobs of every
kind. It is a skill (`skills/us-jobs/SKILL.md`) plus a small public MCP server. The person's agent does the reasoning;
the router only answers from static index files and checks whether a posting is still open when it is about to be shown.
It keeps no resumes, scores nobody and pays for no model calls. It shares no data, Worker or database with the index above.

- **Tools:** `search_jobs`, `find_employers`, `related_titles`, `search_recipes`, `check_jobs`, over MCP at `/mcp` and as
  plain JSON links (`/llms.txt`). LinkedIn, Indeed and similar sites appear as search links only and are never opened.
- **Data:** built daily, once enabled, from the open Stapply dataset, US Census gazetteers and O*NET. We publish titles,
  employers, places, dates, pay lines and links, never posting text. A local build of 2026-12-29 holds about 1.1 million rows.
- **Known gaps:** about 6% of rows have no known state; long office lists and foreign places are sometimes misread; no
  SmartRecruiters jobs.

```bash
pnpm router:setup        # Python 3.12 and pinned packages, once
pnpm router:fetch        # the only step that downloads (about 5 GB)
pnpm router:build --out dist-router/site --ledger-out dist-router/ledger.parquet --init-ledger
pnpm router:validate --dir dist-router/site   # checks the built files
pnpm router:dev          # local server on port 8788
pnpm router:test-build   # the builder's own tests, offline
```

The rules are in `docs/us-jobs-router/`: `DESIGN.md` (why), `CONTRACT.md` (exact behaviour), `BENCHMARK.md` (how it is
judged) and `DECISIONS.md`. Nothing is published before that benchmark is met and the owner agrees.
`.github/workflows/router-daily.yml` can only be started by hand.

## Layout

```
src/lib/        ported core: ATS adapters, normalization, retry/pace, idempotency, guards
src/db/         schema of record + D1 driver seam (miniflare local | wrangler remote)
src/ingest/     one ingest cycle: manifest -> fetch -> completeness gate -> plan -> persist
src/serve/      Cloudflare Worker (search, detail, changes, measured coverage, safe request API, home page)
src/clients/    thin HTTP CLI + stdio MCP clients (same routes, no extra dependency)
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
| `pnpm candidate:identity` | dry-run bundle plus a content-derived SHA-256; deployed Git SHA remains null |
| `pnpm test` | `node:test` offline suite (DNS/native HTTPS jailed, concurrency capped at 2) |
| `pnpm lint` | repo invariants (`scripts/check-invariants.mjs`) |
| `pnpm dev:serve` | local Worker on port 8787 |
| `pnpm ingest` | one ingest cycle against the manifest |
| `pnpm publish:snapshot` | build/verify/rename publish of `exports/` |
| `pnpm manifest:validate` | manifest schema + permission-receipt checks |

## Bounded fixture-only localhost demo

This starts a temporary local D1 database, seeds one checked-in fixture board, syncs reviewed source receipts locally, and binds Wrangler to `127.0.0.1` only. Discovery automation remains safe-disabled; the demo does not fetch public source data. The worker stops after 15 minutes by default (Ctrl-C stops it sooner), and its temporary database is removed.

```sh
export PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH
pnpm demo:serve -- --port 8787 --duration-seconds 900
```

Open the printed copyable homepage URL (`http://127.0.0.1:8787/`) in a browser. In another terminal, use the exact loopback base URL for every client call; do not omit `--base-url`:

```sh
export PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH
pnpm gji -- search --base-url http://127.0.0.1:8787 --q "Clinical Nurse"
pnpm gji -- coverage --base-url http://127.0.0.1:8787
pnpm gji -- changes --base-url http://127.0.0.1:8787 --limit 5
pnpm mcp -- --base-url http://127.0.0.1:8787
```

For request/status/results/stop, submit a fixture-safe request; automation is disabled, so it is durably refused without source collection. Copy the returned `operation_id` into each later command to inspect its terminal state and stop behavior:

```sh
pnpm gji -- request --base-url http://127.0.0.1:8787 --source remoteok-api --max-operations 1 --criteria-json '{"q":"nurse"}'
pnpm gji -- status --base-url http://127.0.0.1:8787 --operation-id <operation-id>
pnpm gji -- results --base-url http://127.0.0.1:8787 --operation-id <operation-id>
pnpm gji -- stop --base-url http://127.0.0.1:8787 --operation-id <operation-id>
```

## Run

```sh
export PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH

pnpm dev:serve                        # Worker API and accessible home on http://localhost:8787
curl -s "http://localhost:8787/api/v1/search?limit=1" | jq
pnpm gji -- search --q nursing          # lifecycle open is not a freshness guarantee
pnpm gji -- job --id <job-id> --fields full
pnpm gji -- changes --limit 50
pnpm mcp -- --base-url https://general-jobs-index.lpbangun.workers.dev
pnpm discovery:schedule -- --fixtures  # one local scheduled step; safe-disabled by default
pnpm discovery:sync-receipts            # complete source receipts → local D1 only

pnpm ingest -- --run-key "cycle-$(date -u +%Y%m%dT%H%M%SZ)" --fixtures   # one cycle, offline fixtures
pnpm manifest:validate                # manifest schema + permission receipts
pnpm publish:snapshot                 # build -> verify -> rename exports/
```

Every cycle takes a run key matching `/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/`;
re-running the same key replays the stored response instead of fetching again. Search filters are
identical in HTTP, CLI and MCP. `status=open|closed|all` filters lifecycle only; current verified-open
freshness is shown separately in row annotations and coverage and is not asserted by a lifecycle filter.
Use `--freshness only --us_eligibility confirmed` for current positively US-eligible matches.
Bare/global-unspecified remote rows remain stored and searchable as `us_eligibility: "unknown"`;
they are held, not counted as confirmed US matches. Coverage reports open/fresh confirmed and
unknown row counts separately; permission and cross-board unique-posting evidence are still
required for qualifying growth claims.

`pnpm deploy:worker` refuses any staged, modified or untracked worktree and labels a deployment only
with the full Git SHA of its clean HEAD. For an uncommitted candidate, `pnpm candidate:identity`
reports a separate content-derived bundle fingerprint and leaves `deployed_git_sha` null; it does not
turn the unchanged base commit into an identity for modified content.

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

HTTP search, details, and change responses retain `discovery_source` name/URL credits for admitted discovery leads; the home page links to the original lead with no `nofollow`. This credits employer discovery, not a claim that all canonical postings were syndicated from that feed. Metadata-only text withholding stays in force.

A pinned admission policy can explicitly opt into `refresh_launch_providers` (a subset of permitted providers), but only with `max_postings_per_board` caps (1–2000) on those provider rules. Without this extension pilots remain net-new-only. Approved/public-page launch refresh never counts as net-new; oversized complete boards fail without truncation, freshness advance, or manufactured closure. Himalayas uses its sanctioned max20/cursor API in a bounded five-page sample, not unrestricted scraping.

Publishing is offline and read-only against D1 (the one write is its own
`ingestion_runs` receipt row); it never fetches and never crawls.

## Tests and lint

`pnpm test` runs the whole offline suite (the fetch-thrower jail is installed
for the run — nothing touches the network), and
`pnpm exec tsx --test evals/*.test.ts` runs the eval gate's `node:test` leg
(the same frozen queries and invariant pins). `pnpm lint` enforces four repo
invariants: the exact ported header line on every `src/lib/*.ts`, the
link-only hosts (LinkedIn, Indeed and others) never used as a manifest source, no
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
