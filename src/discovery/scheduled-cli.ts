// Bounded local scheduled runner. It never selects a remote D1 target; live
// automation remains disabled in the durable control record by default.
import { pathToFileURL } from "node:url";
import { WranglerRemoteDriver } from "../db/d1-driver";
import { applySchema } from "../db/schema-loader";
import { loadSourceReceipts } from "./sources";
import { persistReviewedSourceReceipts } from "./operations";
import { runOneDiscoveryOperation, runScheduledLocalCycle, type ScheduledCycleResult } from "./scheduler";
import { createScheduledFixtureTransport } from "./scheduler-fixtures";

const USAGE = `discovery:schedule — resume or execute one complete local, bounded scheduled cycle

  pnpm discovery:schedule -- [--cycle-key <key>] [--manifest <path>] [--sources <path>] [--fixtures]

The local D1 is the only target. The durable discovery control defaults to
safe-disabled; this command does not enable live collection or new-board admission.`;

export function parseScheduledArgs(argv: string[]): {
  cycleKey: string;
  cycleKeyExplicit: boolean;
  manifestPath: string;
  sourcesPath: string;
  fixtures: boolean;
  help: boolean;
} {
  let cycleKey = `discovery:${new Date().toISOString().replace(/[^0-9TZ]/g, "")}`;
  let cycleKeyExplicit = false;
  let manifestPath = "manifest/boards.json";
  let sourcesPath = "manifest/sources.json";
  let fixtures = false;
  let help = false;
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--") continue;
    if (flag === "--help" || flag === "-h") { help = true; continue; }
    if (flag === "--fixtures") { fixtures = true; continue; }
    if (!["--cycle-key", "--manifest", "--sources"].includes(flag)) throw new Error(`Unknown option ${flag}.`);
    if (seen.has(flag)) throw new Error(`Repeated option ${flag}.`);
    seen.add(flag);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    index += 1;
    if (flag === "--cycle-key") { cycleKey = value; cycleKeyExplicit = true; }
    else if (flag === "--manifest") manifestPath = value;
    else sourcesPath = value;
  }
  return { cycleKey, cycleKeyExplicit, manifestPath, sourcesPath, fixtures, help };
}

export async function runScheduledCli(argv: string[]): Promise<number> {
  const args = parseScheduledArgs(argv);
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const driver = new WranglerRemoteDriver({ mode: "local" });
  await applySchema(driver);
  const sourceReceipts = loadSourceReceipts(args.sourcesPath);
  await persistReviewedSourceReceipts(driver, sourceReceipts as unknown as Record<string, unknown>[], new Date().toISOString());
  const running = args.cycleKeyExplicit ? [] : await driver.query<{ cycle_key: string }>(
    "SELECT cycle_key FROM discovery_cycles WHERE state='running' ORDER BY started_at LIMIT 1",
  );
  const cycleKey = running[0]?.cycle_key ?? args.cycleKey;
  const transport = args.fixtures ? createScheduledFixtureTransport(sourceReceipts) : undefined;
  for (let operation = 0; operation < 4; operation += 1) {
    const tick = await runOneDiscoveryOperation(driver, transport ? { transport } : {});
    if (!tick) break;
  }
  const maxSteps = Math.min(sourceReceipts.length + 2, 128);
  let result: ScheduledCycleResult | null = null;
  for (let step = 0; step < maxSteps; step += 1) {
    result = await runScheduledLocalCycle({
      driver,
      cycleKey,
      sourceReceipts,
      manifestPath: args.manifestPath,
      fixtures: args.fixtures,
      ...(transport ? { transport } : {}),
    });
    if (result.state !== "running") break;
  }
  if (!result) throw new Error("The scheduled discovery loop did not advance.");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.state === "failed" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runScheduledCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`discovery:schedule failed: ${String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
