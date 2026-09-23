// M1 local seeding for the read API: put the SAME fixture state the offline
// tests build into wrangler's local D1, so `pnpm dev:serve` + curl evidence is
// reproducible without any network:
//
//   * apply the schema,
//   * run ONE fixture lifecycle cycle (open rows + the two confirmed-closed
//     rows and their change events), then
//   * seed `fixtures/corpus/search-corpus.json` (the FTS fixture corpus with the
//     non-tech archetypes and a broad term matching >100 rows).
//
// Share the persist root with `wrangler dev`:
//
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH \
//     pnpm exec tsx scripts/seed-local-corpus.ts --persist-to .wrangler/state/v3
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH \
//     pnpm exec wrangler dev --port 8787 --persist-to .wrangler/state/v3
import { WranglerRemoteDriver } from "../src/db/d1-driver";
import { applySchema } from "../src/db/schema-loader";
import { FIXTURE_LIFECYCLE_MANIFEST_PATH, runIngestCycle } from "../src/ingest/run";
import { seedSearchCorpus } from "../src/ingest/search-corpus";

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

  const execution = await runIngestCycle({
    driver,
    runKey: `seed-corpus:${new Date().toISOString()}`,
    manifestPath: FIXTURE_LIFECYCLE_MANIFEST_PATH,
    fixtures: true,
    logger: (line) => process.stderr.write(`seed: ${line}\n`),
  });

  const corpus = await seedSearchCorpus(driver);

  const counts = await driver.query<{ status: string; count: number }>(
    "SELECT status, COUNT(*) AS count FROM jobs GROUP BY status ORDER BY status",
  );
  process.stdout.write(
    `${JSON.stringify(
      {
        persist_to: persistTo ?? "(wrangler default)",
        database,
        cycle_status: execution.summary?.status ?? null,
        corpus,
        job_counts: counts,
      },
      null,
      2,
    )}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`seed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
