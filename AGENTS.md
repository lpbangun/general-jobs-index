# AGENTS.md — general-jobs-index (repo-local rules)

Mission-level instructions (boundaries, contract, orchestrator guidance) live
outside this repository. This file carries the rules that hold **inside** this
repo, for anyone (human or agent) changing it.

## Commands

Node 22 is required (`.nvmrc`); prefix every command with
`PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH`.

| command | what it runs |
|---|---|
| `pnpm install` | installs dev tooling (the only setup-time network step) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm eval` | the frozen golden-query gate (`evals/run.ts`) |
| `pnpm build` | `wrangler deploy --dry-run` — bundles only, publishes nothing |
| `pnpm test` | the offline `node:test` suite (concurrency capped at 2) |
| `pnpm lint` | repo invariants (`scripts/check-invariants.mjs`) |
| `pnpm dev:serve` | local Worker on port 8787 |
| `pnpm ingest -- --run-key <key>` | one ingest cycle against the manifest |
| `pnpm publish:snapshot` | build → verify → rename publish of `exports/` |
| `pnpm manifest:validate` | manifest schema + permission-receipt checks |

`pnpm exec tsx --test evals/*.test.ts` runs the eval gate's `node:test` leg —
the same frozen-query cases and the same invariant pins as the other gates.

## Hard rules

- **Offline by default.** Tests, evals and builds must run with no network
  access (fixture data only; `tests/helpers/fetch-jail.ts` installs the
  thrower). A gate that needs the network is a defect, not a convenience.
- **`pnpm lint` changes only on the owner's decision.** `scripts/check-invariants.mjs`
  enforces four rule groups: (a) the exact ported header line as line 1 of every
  `src/lib/*.ts`, (b) link-only hosts are listed and never used as a manifest
  source, (c) no login, fit-scoring or vector/LLM tokens under `src/`, (d) no
  secret patterns. If it is red, fix the code — not the rule.
- **This is a router (owner decision, 2026-12-29).** The server may fetch permitted
  sources while answering a question, with timeouts, caching and rate limits. Check
  that a posting is still live before presenting it as open.
- **LinkedIn and Indeed are links only.** Give agents searches and links to them;
  never fetch, scrape or store their pages.
- **Ported behavior is verbatim.** Guards, regexes, error strings and formulas
  copied from the port source keep their exact semantics; never weaken an
  assertion or a guard to make a test pass.
- **Never auto-ingest a `pending` or `retired` manifest board**, and never fetch
  a link-only host from `tests/fixtures/forbidden-hosts.json`.
- **No secrets** in code, fixtures, logs or commits.
- **`deploy/systemd/` is documentation.** The units are checked in and are
  never enabled on any host from this repository.

## Git policy (process rule)

- **Never force-push and never rewrite published history.** History stays
  linear on `main`; corrections are new commits on top.
- This is a written process rule only (decision #58). Do **not** add a
  monitoring or enforcement subsystem for it — none exists and none may be
  added.

## Where things live

- `src/lib/` — ported core (adapters, normalization, retry/pace, idempotency,
  guards). Every file's line 1 is the MIT header.
- `src/db/` — `schema.sql` is the schema of record; `d1-driver.ts` is the only
  DB seam (miniflare local | batched `wrangler d1 execute --remote`).
- `src/ingest/`, `src/serve/`, `src/publish/` — the cycle runner, the read API, and the atomic publisher.
- `tests/` — offline suites; `tests/fixtures/forbidden-hosts.json` lists
  the link-only hosts; `tests/helpers/` holds the
  fetch jail, D1 bootstrapping and lifecycle harnesses.
- `evals/` — the frozen golden queries (`pnpm eval`) and the invariant pins
  (`evals/invariants-pin.test.ts`, also run by `pnpm test` through the
  `tests/invariants-pin.test.ts` shim).
- `manifest/` — employer registry + permission receipts (reviewed data, not
  code).
- `deploy/systemd/` — checked-in units + README (never enabled).
