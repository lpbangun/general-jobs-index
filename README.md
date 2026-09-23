# general-jobs-index

An independent, hiring-signal-first index of US-eligible job postings. Boards are discovered from
cleared indexes and datasets whose leads carry hiring evidence, permission-reviewed into
`manifest/boards.json`, ingested in full into Cloudflare D1, and served through a read-only
Cloudflare Worker API (no query-time crawling).

## Layout

```
src/lib/        ported core: ATS adapters, normalization, retry/pace, idempotency, guards
src/db/         schema of record + D1 driver seam (miniflare local | wrangler remote)
src/ingest/     one ingest cycle: manifest -> fetch -> completeness gate -> plan -> persist
src/serve/      Cloudflare Worker read API (search, job detail, changes, coverage, llms.txt)
src/publish/    atomic export publisher (exports/jobs.jsonl, exports/changes.json)
manifest/       employer registry (boards.json) + receipts/ for prove-or-retire decisions
fixtures/       offline fixture data (fetch jail: tests never touch the network)
evals/          golden-query evaluation gate (pnpm eval): evals/golden-queries.json + evals/run.ts
exports/        generated published snapshots
reports/        cycle evidence (reports/cycle-<N>/)
deploy/systemd/ checked-in scheduled-unit documentation (never enabled by this repo)
scripts/        repo invariant checks (pnpm lint)
tests/          node:test suites (offline)
```

## Setup

Node 22 is required (`.nvmrc`); use the nvm prefix on every command.

```sh
PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm install
```

## Gates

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
