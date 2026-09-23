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
- Never force-push or rewrite published history.
