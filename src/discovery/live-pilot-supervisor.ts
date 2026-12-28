import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseDiscoveryPilotEnvelope } from "./pilot";
import { assertPilotCollectionTime, pilotCollectionDeadlineMs } from "./pilot-deadline";

export type OwnedPilotProcess = {
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  signal(signal: NodeJS.Signals): void;
};
type Launch = (argv: readonly string[], env: NodeJS.ProcessEnv) => OwnedPilotProcess;
const ENV_HASH = "GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256";

function launchOwned(argv: readonly string[], env: NodeJS.ProcessEnv): OwnedPilotProcess {
  const child = spawn(process.execPath, [...argv], { env, detached: true, stdio: "inherit" });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return { done, signal: (signal) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  } };
}

/** A finite issuing-host runner, not an installed schedule or a general process monitor. */
export async function runSupervisedLivePilot(envelopePath: string, options: {
  env?: NodeJS.ProcessEnv;
  /** A fresh independent operator uses the same finite owned-group stop, without a collector. */
  stopOnly?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  launch?: Launch;
  write?: (receipt: Record<string, unknown>) => void;
} = {}): Promise<number> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const launch = options.launch ?? launchOwned;
  const write = options.write ?? ((receipt) => process.stdout.write(`${JSON.stringify(receipt)}\n`));
  const bytes = await readFile(envelopePath);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (env[ENV_HASH] !== hash) throw new Error("activation_envelope_hash_not_explicitly_approved");
  const envelope = parseDiscoveryPilotEnvelope(JSON.parse(bytes.toString("utf8")));
  if (envelope.format !== "gji.discovery.pilot.v4") throw new Error("activation_absolute_envelope_required");
  if (!options.stopOnly) assertPilotCollectionTime(envelope, new Date(now()), 30_000);
  const hard = Date.parse(envelope.window.hard_deadline_at!);
  const collectionCutoff = pilotCollectionDeadlineMs(envelope, now());
  // 1s TERM + 5s kill observation + 32s settlement + 360s stop + 6s
  // terminal margin + 1s slack. Every accepted floor must cover forced exit.
  if (!options.stopOnly && hard - collectionCutoff < 405_000) {
    throw new Error("activation_supervised_cleanup_reserve_unavailable");
  }
  const receipt = { activation_sha256: hash, hard_deadline_at: new Date(hard).toISOString(),
    collection_deadline_at: new Date(collectionCutoff).toISOString(), cwd: process.cwd() };

  const waitForOwned = async (owned: OwnedPilotProcess, cutoff: number) => {
    let ended = false;
    let result: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let failure: unknown;
    owned.done.then((value) => { result = value; ended = true; }, (error) => { failure = error; ended = true; });
    while (!ended && now() < cutoff) await sleep(Math.min(250, cutoff - now()));
    if (ended) { if (failure) throw failure; return { forced: false, result: result! }; }
    owned.signal("SIGTERM");
    const graceEnd = Math.min(hard - 5_000, now() + 1_000);
    while (!ended && now() < graceEnd) await sleep(Math.min(100, graceEnd - now()));
    if (!ended) owned.signal("SIGKILL");
    const killEnd = Math.min(hard - 1_000, now() + 5_000);
    while (!ended && now() < killEnd) await sleep(Math.min(100, killEnd - now()));
    if (!ended) throw new Error("activation_owned_process_exit_unverified");
    if (failure) throw failure;
    return { forced: true, result: result! };
  };

  let collectorClean = true;
  if (!options.stopOnly) {
    const collectArgv = ["--import", "tsx", "src/discovery/pilot-cli.ts", "--envelope", envelopePath];
    write({ ...receipt, phase: "collector_start", argv: [process.execPath, ...collectArgv], at: new Date(now()).toISOString() });
    const collector = launch(collectArgv, { ...env, GJI_LIVE_PILOT_PROCESS_GROUP: "owned" });
    let collected: Awaited<ReturnType<typeof waitForOwned>>;
    try { collected = await waitForOwned(collector, collectionCutoff); }
    catch (error) {
      // Infrastructure failure does not waive the independently budgeted stop.
      write({ ...receipt, phase: "collector_failure", error: String(error), at: new Date(now()).toISOString() });
      collector.signal("SIGKILL");
      collected = { forced: true, result: { code: null, signal: null } };
    }
    if (!collected.forced) collector.signal("SIGKILL");
    write({ ...receipt, phase: "collector_exit", ...collected, at: new Date(now()).toISOString() });
    collectorClean = !collected.forced && collected.result.code === 0;
    if (!collectorClean) await sleep(32_000);
  }
  if (now() + 360_000 >= hard - 6_000) throw new Error("activation_independent_stop_time_unavailable");
  const stopArgv = ["--import", "tsx", "src/discovery/pilot-stop-cli.ts", "--envelope", envelopePath];
  write({ ...receipt, phase: "independent_stop_start", argv: [process.execPath, ...stopArgv], at: new Date(now()).toISOString() });
  const operator = launch(stopArgv, { ...env, GJI_LIVE_PILOT_PROCESS_GROUP: "owned" });
  try {
    const stopped = await waitForOwned(operator, now() + 360_000);
    write({ ...receipt, phase: "independent_stop_exit", ...stopped, at: new Date(now()).toISOString() });
    if (stopped.forced || stopped.result.code !== 0 || now() >= hard) {
      throw new Error("activation_independent_stop_unverified");
    }
  } finally {
    // Includes D1 children and any pipe-holding descendants after failure/exit.
    operator.signal("SIGKILL");
  }
  // The real stop child checks hash-bound stopped/disabled/closed before exit0.
  // Collector failure stays failure even when independent cleanup succeeds.
  return collectorClean ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const stopOnly = args[0] === "--stop-only";
  if (stopOnly) args.shift();
  if (args.length !== 2 || args[0] !== "--envelope" || !args[1]) {
    process.stderr.write("Usage: pnpm discovery:live -- [--stop-only] --envelope <exact-approved-v4-envelope.json>\n");
    process.exitCode = 1;
  } else {
    runSupervisedLivePilot(args[1], { stopOnly }).then((code) => { process.exitCode = code; }, (error: unknown) => {
      process.stderr.write(`supervised pilot failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  }
}
