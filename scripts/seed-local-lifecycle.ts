// M1 local seeding: run ONE offline ingest cycle against the LOCAL wrangler D1
// so the fixture lifecycle the read surfaces need exists:
//
//   * one board's payload sequence opens 22 postings and then serves the smaller
//     payload, so exactly two identities are confirmed closed (status=closed +
//     closed_at, rows retained) with two `job_closed` change events sharing ONE
//     `occurred_at` (the tied-timestamp case VAL-READ-014 and VAL-API-012/017
//     need),
//   * one board is configured to fail (failed receipt, freshness untouched),
//   * the pending/retired entries are recorded as skipped and never fetched.
//
// No network: every payload comes from the checked-in fixture jail. This is the
// same path the contract's bare `pnpm ingest --run-key <key>` takes while
// `manifest/boards.json` does not exist yet; the script exists so a caller can
// pick the run key and the persist root explicitly. Run it with the same persist
// root as `wrangler dev`:
//
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH \
//     pnpm exec tsx scripts/seed-local-lifecycle.ts [--persist-to <dir>]
//
// Then start the dev API (`pnpm dev:serve`) against that state, or read it with
// `wrangler d1 execute general-jobs-index --local [--persist-to <dir>]`.
import { WranglerRemoteDriver } from "../src/db/d1-driver";
import { applySchema } from "../src/db/schema-loader";
import { FIXTURE_LIFECYCLE_MANIFEST_PATH, runIngestCycle } from "../src/ingest/run";

function parseArgs(argv: string[]) {
  let persistTo: string | undefined;
  let database = "general-jobs-index";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--persist-to") persistTo = argv[index + 1];
    else if (argv[index] === "--database") database = argv[index + 1] ?? database;
  }
  return { persistTo, database };
}

async function main() {
  const { persistTo, database } = parseArgs(process.argv.slice(2));
  const driver = new WranglerRemoteDriver({ database, mode: "local", persistTo });
  await applySchema(driver);

  const runKey = `seed:${new Date().toISOString()}`;
  const execution = await runIngestCycle({
    driver,
    runKey,
    manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
    fixtures: true,
    logger: (line) => process.stderr.write(`seed: ${line}\n`),
  });

  const open = await driver.query<{ id: string }>(
    "SELECT id FROM jobs WHERE status='open' ORDER BY id LIMIT 1",
  );
  const closed = await driver.query<{ id: string; externalId: string; closedAt: string }>(
    `SELECT id, external_id AS externalId, closed_at AS closedAt
      FROM jobs WHERE status='closed' ORDER BY id`,
  );
  const tied = await driver.query<{ occurredAt: string; events: number }>(
    `SELECT occurred_at AS occurredAt, COUNT(*) AS events FROM changes
      GROUP BY occurred_at HAVING COUNT(*) > 1 ORDER BY occurredAt`,
  );
  const summary = {
    kind: execution.kind,
    run_key: runKey,
    fixture_manifest: FIXTURE_LIFECYCLE_MANIFEST_PATH,
    cycle_status: execution.summary?.status ?? null,
    skipped: execution.summary?.skipped_boards ?? [],
    open_rows: (
      await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE status='open'")
    )[0]?.count,
    closed_rows: closed,
    sample_open_id: open[0]?.id ?? null,
    sample_closed_id: closed[0]?.id ?? null,
    tied_change_timestamps: tied,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`seed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
