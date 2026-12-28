import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { WranglerRemoteDriver, type D1Driver } from "../db/d1-driver";
import { configuredD1Target, parseDiscoveryPilotEnvelope, stopPilotWindowIndependently } from "./pilot";
import { parsePilotArgs } from "./pilot-cli";
import { PilotEmergencyJournal } from "./pilot-emergency-journal";
import { MeteredPilotD1Driver } from "./pilot-meter";
import { armPilotStopWatchdog } from "./pilot-deadline";

/** No probes, bootstrap, deployment, collection, lease stealing, or raw-console fallback. */
export async function runIndependentPilotStop(argv: string[], dependencies: {
  cwd?: string;
  env?: Record<string, string | undefined>;
  createDriver?: (databaseName: string) => D1Driver;
  now?: () => Date;
  writeOutput?: (text: string) => void;
  /** Offline fixtures only; no operator CLI option can change the authoritative root. */
  emergencyJournalRoot?: string;
} = {}): Promise<number> {
  const args = parsePilotArgs(argv);
  const writeOutput = dependencies.writeOutput ?? ((text: string) => process.stdout.write(text));
  if (args.help) {
    writeOutput("pnpm discovery:pilot-stop -- --envelope <exact-approved-envelope.json>\nRun on the pilot's original host and cwd; retain its durable .wrangler/pilot-emergency journal.\n");
    return 0;
  }
  const cwd = dependencies.cwd ?? process.cwd();
  const bytes = await readFile(args.envelopePath!);
  const activationSha256 = createHash("sha256").update(bytes).digest("hex");
  if ((dependencies.env ?? process.env).GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256 !== activationSha256) {
    throw new Error("activation_envelope_hash_not_explicitly_approved");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("activation_envelope_json_invalid"); }
  const envelope = parseDiscoveryPilotEnvelope(parsed);
  const target = configuredD1Target(await readFile(`${cwd}/wrangler.toml`, "utf8"));
  if (target.database_name !== envelope.target.database_name || target.database_id !== envelope.target.database_id) {
    throw new Error("activation_wrangler_d1_binding_mismatch");
  }
  // Opening without enroll fails closed if the issuing host's state is lost.
  // Allocate all four target statements before any enforcing D1 write occurs.
  const journal = PilotEmergencyJournal.open(cwd, envelope, activationSha256, { root: dependencies.emergencyJournalRoot });
  const tickets = journal.allocate(4);
  const raw = dependencies.createDriver?.(target.database_name) ?? new WranglerRemoteDriver({
    mode: "remote", database: target.database_name, cwd, commandTimeoutMs: 10_000,
    detachedCommands: envelope.format !== "gji.discovery.pilot.v4",
  });
  const meter = new MeteredPilotD1Driver(raw, activationSha256, envelope, 0, tickets);
  await stopPilotWindowIndependently({ driver: meter.emergencyDriver(), envelope, activationSha256,
    at: (dependencies.now ?? (() => new Date()))().toISOString() });
  writeOutput(`${JSON.stringify({ status: "stopped_verified", activation_sha256: activationSha256,
    scope: "same_host_issued_pilot_and_supported_operator_only", leases: "untouched" })}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const main = async () => {
    const argv = process.argv.slice(2);
    const args = parsePilotArgs(argv);
    let disarm = () => undefined as void;
    if (!args.help) {
      const bytes = await readFile(args.envelopePath!);
      if (createHash("sha256").update(bytes).digest("hex") !== process.env.GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256) {
        throw new Error("activation_envelope_hash_not_explicitly_approved");
      }
      let parsed: unknown;
      try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("activation_envelope_json_invalid"); }
      const envelope = parseDiscoveryPilotEnvelope(parsed);
      if (envelope.format === "gji.discovery.pilot.v4" && process.env.GJI_LIVE_PILOT_PROCESS_GROUP !== "owned") {
        throw new Error("activation_supervised_independent_stop_required: use pnpm discovery:live -- --stop-only --envelope <exact-approved-v4-envelope.json>");
      }
      disarm = armPilotStopWatchdog(envelope, envelope.format === "gji.discovery.pilot.v4");
    }
    try { return await runIndependentPilotStop(argv); }
    finally { disarm(); }
  };
  main().then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`discovery:pilot-stop failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
