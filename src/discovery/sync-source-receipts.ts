// Copy the complete reviewed source-receipt file into local D1 for offline
// Worker operation tests and local development. This command is local-only.
import { WranglerRemoteDriver } from "../db/d1-driver";
import { applySchema } from "../db/schema-loader";
import { loadSourceReceipts } from "./sources";
import { pathToFileURL } from "node:url";
import { persistReviewedSourceReceipts } from "./operations";

export async function syncSourceReceipts(
  sourcesPath = "manifest/sources.json",
  now = new Date().toISOString(),
  persistTo?: string,
): Promise<number> {
  const driver = new WranglerRemoteDriver({ mode: "local", ...(persistTo ? { persistTo } : {}) });
  await applySchema(driver);
  const receipts = loadSourceReceipts(sourcesPath);
  return persistReviewedSourceReceipts(driver, receipts as unknown as Record<string, unknown>[], now);
}

function parseArgs(argv: string[]): { sourcesPath: string; persistTo?: string; help: boolean } {
  const values = { sourcesPath: "manifest/sources.json", persistTo: undefined as string | undefined, help: false };
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (flag === "--help" || flag === "-h") { values.help = true; continue; }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    index += 1;
    if (flag === "--sources") values.sourcesPath = value;
    else if (flag === "--persist-to") values.persistTo = value;
    else throw new Error(`Unsupported source-sync option ${flag}.`);
  }
  return values;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write("Usage: pnpm discovery:sync-receipts -- [--sources path] [--persist-to local-dir]\n");
    } else {
      syncSourceReceipts(args.sourcesPath, new Date().toISOString(), args.persistTo).then(
        (changes) => process.stdout.write(`${JSON.stringify({ mode: "local", changed_receipts: changes })}\n`),
        (error: unknown) => {
          process.stderr.write(`source receipt sync failed: ${String(error)}\n`);
          process.exitCode = 1;
        },
      );
    }
  } catch (error) {
    process.stderr.write(`source receipt sync failed: ${String(error)}\n`);
    process.exitCode = 1;
  }
}
