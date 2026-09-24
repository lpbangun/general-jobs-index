// Local read-state seeding for the M2 coverage evidence (VAL-READ-026/028/029):
// register EVERY entry of `manifest/boards.json` in the `board_sources` registry
// the coverage surface reads — into a DEDICATED persist root, so the three
// review-status buckets sum EXACTLY to `jq length manifest/boards.json` and
// `prove_or_retire` lists the manifest's recruitee/smartrecruiters entries.
//
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH \
//     pnpm exec tsx scripts/seed-manifest-registry.ts --persist-to .wrangler/state/v3-registry
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH \
//     pnpm exec wrangler dev --port 8789 --persist-to .wrangler/state/v3-registry
//
// Why a dedicated root: the shared `.wrangler/state/v3` root carries the M1
// fixture lifecycle + search corpus boards, whose registry rows are NOT in the
// current manifest — mixing them would make the manifest comparison off by the
// fixture count. This root carries the real registry ONLY.
//
// The seed NEVER fetches anything: it applies the schema and writes the
// registry rows (approved `enabled=1`, pending/retired `enabled=0` with no
// committed resolution) in ONE batched driver call. No `board_runs` receipt is
// written for a pending/retired entry (decision #25) — registration is not an
// attempt.
import { WranglerRemoteDriver } from "../src/db/d1-driver";
import { applySchema } from "../src/db/schema-loader";
import { loadManifest } from "../src/ingest/manifest";
import { registerManifestEntries } from "../src/ingest/receipts";

function parseArgs(argv: string[]) {
  let persistTo: string | undefined;
  let database = "general-jobs-index";
  let manifestPath = "manifest/boards.json";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--persist-to") persistTo = argv[index + 1];
    else if (argv[index] === "--database") database = argv[index + 1] ?? database;
    else if (argv[index] === "--manifest") manifestPath = argv[index + 1] ?? manifestPath;
  }
  return { persistTo, database, manifestPath };
}

async function main() {
  const { persistTo, database, manifestPath } = parseArgs(process.argv.slice(2));
  const driver = new WranglerRemoteDriver({ database, mode: "local", persistTo });
  await applySchema(driver);

  const entries = loadManifest(manifestPath);
  const now = new Date().toISOString();
  await registerManifestEntries(driver, entries, now);

  const reviewRows = await driver.query<{ review_status: string; n: number }>(
    "SELECT review_status, COUNT(*) AS n FROM board_sources GROUP BY review_status ORDER BY review_status",
  );
  const [distinct] = await driver.query<{ n: number }>(
    "SELECT COUNT(DISTINCT board_id) AS n FROM board_sources",
  );
  const registry: Record<string, number> = {};
  for (const row of reviewRows) registry[row.review_status] = Number(row.n);
  const registryTotal = Object.values(registry).reduce((sum, n) => sum + n, 0);
  process.stdout.write(
    `${JSON.stringify(
      {
        persist_to: persistTo ?? "(wrangler default)",
        database,
        manifest: manifestPath,
        manifest_entries: entries.length,
        registry,
        registry_total: registryTotal,
        distinct_boards: Number(distinct?.n ?? 0),
        reconciles: registryTotal === entries.length,
      },
      null,
      2,
    )}\n`,
  );
  if (registryTotal !== entries.length) {
    process.stderr.write(
      `seed-manifest-registry: the registry holds ${registryTotal} rows but the manifest has ` +
        `${entries.length} entries — use a dedicated --persist-to root for this seed.\n`,
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`seed-manifest-registry: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
