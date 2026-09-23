# general-jobs-index scheduled units — CHECKED IN, NEVER ENABLED

These units are **documentation**. This repository never enables them, on any
host: no build step, test, worker or validator runs `systemctl enable` /
`systemctl start` on them, and no host in this mission has them installed. Real
ingest cycles are run explicitly by an operator (see the root `README.md`
"Run" section). Enabling a timer is an operator decision outside this build.

## Files

| File | Purpose |
|---|---|
| `general-jobs-index.service` | one `pnpm ingest -- --run-key …` cycle (`Type=oneshot`) |
| `general-jobs-index.timer` | would schedule that cycle twice a day (`OnCalendar=*-*-* 06,18:00:00 UTC`) |

## What a cycle does

`pnpm ingest -- --run-key <key>` loads `manifest/boards.json`, fetches only
`review_status: approved` boards in full, runs the completeness gate and the
`MASS_DELETION_GUARD`, persists through `canonical-refresh-store`, and writes
the run receipts (`ingestion_runs` / `board_runs`). The run key must match
`/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/` and makes a re-run of the same cycle a
no-op replay (`kind: "replayed"`).

## Running a cycle by hand (what operators actually do)

```sh
PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH \
  pnpm ingest -- --run-key "cycle-$(date -u +%Y%m%dT%H%M%SZ)"
```

Remote D1 access goes through `wrangler d1 execute --remote` with batched
statements (one invocation per board per cycle); wrangler OAuth must already be
configured. `WRANGLER_SEND_METRICS=false` keeps wrangler's own telemetry off.

## If an operator ever wants a timer

Copy the two units to `/etc/systemd/system/`, adjust `WorkingDirectory`,
`PATH` and the run-key template to the host, then enable them **there** — never
from this repository. The `[Install]` sections are provided so the units are
well-formed for that decision; nothing here enables them.

## Boundaries

- Zero forbidden-host network calls, ever (the single allowed list lives at
  `tests/fixtures/forbidden-hosts.json`; the offline suite runs under a fetch
  thrower).
- Never auto-ingest a `pending`/`retired` manifest board.
- The checked-in units must keep working with the run-key gate — a cycle without
  a valid key exits before any fetch.
