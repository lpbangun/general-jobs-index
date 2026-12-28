import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { WranglerRemoteDriver, type D1Driver } from "../db/d1-driver";
import { applySchema, schemaStatements } from "../db/schema-loader";
import { syncScheduledSourceReceipts } from "./scheduler";
import { grantDiscoveryAdmissionPolicy, type CandidateBoardVerifier } from "./admission";
import type { DiscoveryTransport, SourceCollector } from "./collectors";
import { collectionGate } from "./sources";
import type { ManifestBoard } from "../ingest/manifest";
import type { SourceReceipt } from "./types";
import {
  assertPilotActivationControl,
  assertPilotSourceReceiptsSynced,
  initializePilotBudget,
  finalizePilotWindow,
  PILOT_D1_BOOTSTRAP_CALLS,
  PILOT_D1_BOOTSTRAP_COMMAND_BYTES,
  PILOT_D1_BOOTSTRAP_RESULT_BYTES,
  mergePilotSourceReceipts,
  parseDiscoveryPilotEnvelope,
  runCadencedDiscoveryPilot,
  setPilotWindowActive,
  sourceReceiptSetSha256,
  verifyDeployedPilotWorker,
  verifyRemotePilotTarget,
  type DiscoveryPilotEnvelope,
  type PilotCommand,
} from "./pilot";
import { loadPilotInputs } from "./pilot";
import { MeteredPilotD1Driver, PILOT_D1_EMERGENCY_RESERVE } from "./pilot-meter";
import { PilotEmergencyJournal } from "./pilot-emergency-journal";
import { armPilotCollectionWatchdog, assertPilotCollectionTime, pilotCollectionDeadlineMs } from "./pilot-deadline";

const ENVELOPE_HASH_ENV = "GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256";
const USAGE = `Bounded remote discovery pilot. This is a finite cadence runner, not a daemon.

  pnpm discovery:pilot -- --envelope <approved-envelope.json>

Requires a reviewed v3 envelope whose exact file SHA-256 is in ${ENVELOPE_HASH_ENV}.
It binds the uncommitted content and bundle, base commit, account, database, complete
admission policy and source-receipt set, actions, cadence and cumulative budgets. Actions
run in order: apply schema, sync reviewed baseline and supplemental receipts, grant the
exact policy while controls remain disabled, deploy the exact candidate, enable controls,
then run the finite pilot and disable/close it.`;

export function parsePilotArgs(argv: string[]): { envelopePath: string | null; help: boolean } {
  const args = [...argv];
  if (args[0] === "--") args.shift();
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { envelopePath: null, help: true };
  if (args.length !== 2 || args[0] !== "--envelope" || !args[1] || args[1]!.startsWith("--")) {
    throw new Error("Usage: pnpm discovery:pilot -- --envelope <approved-envelope.json>");
  }
  return { envelopePath: args[1]!, help: false };
}

function commandRunner(detached = true): PilotCommand {
  return (command, args, cwd) => new Promise((resolve) => {
    const child = spawn(command, [...args], { cwd, env: process.env, detached,
      stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const signalOwnedGroup = (signal: NodeJS.Signals) => {
      if (detached && process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, signal); return; } catch { /* fall through to the direct child */ }
      }
      child.kill(signal);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      signalOwnedGroup("SIGTERM");
      forceKill = setTimeout(() => signalOwnedGroup("SIGKILL"), 1_000);
      forceKill.unref();
    }, 30_000);
    timeout.unref();
    const clearTimers = () => {
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
    };
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => { if (stdout.length < 2_000_000) stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { if (stderr.length < 64_000) stderr += part; });
    child.once("error", (error) => {
      clearTimers();
      resolve({ code: 1, stdout, stderr: `${stderr}${String(error)}` });
    });
    child.once("close", (code, signal) => {
      clearTimers();
      const timeoutNote = timedOut
        ? `Owned command process group was terminated after 30000ms (signal=${signal ?? "none"}, exit=${code ?? "unknown"}).`
        : "";
      resolve({ code: timedOut ? 1 : code ?? 1, stdout,
        stderr: timeoutNote ? `${stderr}${stderr ? "\n" : ""}${timeoutNote}` : stderr });
    });
  });
}

export async function runRemoteDiscoveryPilot(
  argv: string[],
  dependencies: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    runCommand?: PilotCommand;
    fetchImpl?: typeof fetch;
    createDriver?: (databaseName: string) => D1Driver;
    now?: () => Date;
    sleep?: (milliseconds: number) => Promise<void>;
    writeOutput?: (text: string) => void;
    fixtures?: boolean;
    transport?: DiscoveryTransport;
    collectors?: Record<string, SourceCollector>;
    verifyCandidate?: CandidateBoardVerifier;
    verificationTransport?: NonNullable<Parameters<CandidateBoardVerifier>[5]>;
    verificationHostPacer?: NonNullable<Parameters<CandidateBoardVerifier>[6]>;
    manifestEntries?: readonly ManifestBoard[];
    /** Test-only isolated issuance root; supported commands always use cwd/.wrangler. */
    emergencyJournalRoot?: string;
  } = {},
): Promise<number> {
  const args = parsePilotArgs(argv);
  const writeOutput = dependencies.writeOutput ?? ((text: string) => process.stdout.write(text));
  if (args.help) { writeOutput(`${USAGE}\n`); return 0; }
  const cwd = dependencies.cwd ?? process.cwd();
  const envelopePath = args.envelopePath!;
  const bytes = await readFile(envelopePath);
  const activationSha256 = createHash("sha256").update(bytes).digest("hex");
  const expectedSha256 = (dependencies.env ?? process.env)[ENVELOPE_HASH_ENV]?.toLowerCase();
  if (!expectedSha256 || !/^[a-f0-9]{64}$/.test(expectedSha256) || expectedSha256 !== activationSha256) {
    throw new Error("activation_envelope_hash_not_explicitly_approved");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error("activation_envelope_json_invalid"); }
  const envelope: DiscoveryPilotEnvelope = parseDiscoveryPilotEnvelope(parsed);
  const clock = dependencies.now ?? (() => new Date());
  assertPilotCollectionTime(envelope, clock(), 30_000);
  const stopStatements = 2 * envelope.window.max_cycles + 7;
  const stopCalls = 4 * envelope.window.max_cycles + 13;
  const stopRuntimeMs = (2 * envelope.window.max_cycles + 6) * 20_000;
  if (stopStatements > PILOT_D1_EMERGENCY_RESERVE.statements ||
      stopCalls > PILOT_D1_EMERGENCY_RESERVE.calls ||
      stopStatements * 4_000 > PILOT_D1_EMERGENCY_RESERVE.resultBytes ||
      stopRuntimeMs > PILOT_D1_EMERGENCY_RESERVE.runtimeMs ||
      envelope.budgets.max_remote_db_calls < PILOT_D1_BOOTSTRAP_CALLS + PILOT_D1_EMERGENCY_RESERVE.calls + 3 ||
      envelope.budgets.max_remote_db_command_bytes < PILOT_D1_BOOTSTRAP_COMMAND_BYTES +
        PILOT_D1_EMERGENCY_RESERVE.commandBytes + 1_000 ||
      envelope.budgets.max_remote_db_result_bytes < PILOT_D1_BOOTSTRAP_RESULT_BYTES +
        PILOT_D1_EMERGENCY_RESERVE.resultBytes + 1_000 ||
      envelope.budgets.max_total_runtime_ms < PILOT_D1_EMERGENCY_RESERVE.runtimeMs + 1_000) {
    throw new Error("activation_emergency_stop_reserve_unavailable");
  }
  const command = dependencies.runCommand ?? commandRunner(envelope.format !== "gji.discovery.pilot.v4");
  const runCommand: PilotCommand = async (...args) => {
    assertPilotCollectionTime(envelope, clock(), 30_000);
    return command(...args);
  };
  const fetchImpl: typeof fetch = async (...args) => {
    assertPilotCollectionTime(envelope, clock(), 10_000);
    return (dependencies.fetchImpl ?? fetch)(...args);
  };
  const wrangler = await readFile(`${cwd}/wrangler.toml`, "utf8");
  const inputs = await loadPilotInputs({
    sourcesPath: `${cwd}/manifest/sources.json`,
    manifestPath: `${cwd}/manifest/boards.json`,
  });
  const sourceReceipts = mergePilotSourceReceipts(inputs.sourceReceipts, envelope.supplemental_source_receipts);
  if (await sourceReceiptSetSha256(sourceReceipts) !== envelope.target.source_receipts_sha256) {
    throw new Error("activation_source_receipt_set_hash_mismatch");
  }
  const receiptsById = new Map(sourceReceipts.map((receipt) => [receipt.source_id, receipt]));
  if (envelope.admission_policy.permitted_sources.some((sourceId) => {
    const receipt = receiptsById.get(sourceId);
    const reviewedAt = receipt?.reviewed_at ?? "";
    return !receipt || !collectionGate(receipt).collect || !receipt.reviewed_by?.trim() ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(reviewedAt) ||
      !Number.isFinite(Date.parse(reviewedAt)) || Date.parse(reviewedAt) > Date.parse(envelope.approval.approved_at);
  })) throw new Error("activation_policy_source_receipt_unavailable");
  const schemaSql = await readFile(`${cwd}/src/db/schema.sql`, "utf8");
  const budgetDdl = schemaStatements(schemaSql).find((statement) =>
    /^CREATE TABLE IF NOT EXISTS discovery_pilot_budget\b/i.test(statement.trim()));
  if (!budgetDdl) throw new Error("activation_window_budget_schema_missing");
  await verifyRemotePilotTarget(envelope, {
    cwd,
    wranglerToml: wrangler,
    runCommand,
    fetchImpl,
    skipWorkerCheck: envelope.actions.includes("deploy_worker"),
  });
  assertPilotCollectionTime(envelope, clock(), 30_000);
  const journal = PilotEmergencyJournal.open(cwd, envelope, activationSha256, {
    enroll: true, root: dependencies.emergencyJournalRoot,
  });
  journal.claimLaunch();
  const rawDriver = dependencies.createDriver?.(envelope.target.database_name) ??
    new WranglerRemoteDriver({ mode: "remote", database: envelope.target.database_name, commandTimeoutMs: 10_000,
      detachedCommands: envelope.format !== "gji.discovery.pilot.v4" });
  await rawDriver.run(budgetDdl);
  const initialBudget = await initializePilotBudget(rawDriver, envelope, activationSha256,
    (dependencies.now ?? (() => new Date()))().toISOString());
  const bootstrap = await rawDriver.run(`UPDATE discovery_pilot_budget SET
    used_remote_db_calls=used_remote_db_calls+?,
    used_remote_db_command_bytes=used_remote_db_command_bytes+?,
    used_remote_db_result_bytes=MIN(used_remote_db_result_bytes+?,max_remote_db_result_bytes)
    WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=?
      AND emergency_reserve_booked=1
      AND used_remote_db_calls+?<=max_remote_db_calls
      AND used_remote_db_command_bytes+?<=max_remote_db_command_bytes
      AND used_remote_db_result_bytes+?<=max_remote_db_result_bytes`,
    [PILOT_D1_BOOTSTRAP_CALLS,PILOT_D1_BOOTSTRAP_COMMAND_BYTES,PILOT_D1_BOOTSTRAP_RESULT_BYTES,
      activationSha256,activationSha256,envelope.target.policy_sha256,
      PILOT_D1_BOOTSTRAP_CALLS,PILOT_D1_BOOTSTRAP_COMMAND_BYTES,PILOT_D1_BOOTSTRAP_RESULT_BYTES]);
  if (bootstrap.changes !== 1) throw new Error("activation_remote_db_bootstrap_budget_exhausted");
  journal.markReady(true);
  const driver = new MeteredPilotD1Driver(rawDriver, activationSha256, envelope,
    Number(initialBudget.used_remote_db_result_bytes) + PILOT_D1_BOOTSTRAP_RESULT_BYTES, journal);
  assertPilotCollectionTime(envelope, clock(), 30_000);
  await applySchema(driver);
  assertPilotCollectionTime(envelope, clock(), 30_000);
  const bootstrapAt = (dependencies.now ?? (() => new Date()))().toISOString();
  await syncScheduledSourceReceipts(driver, sourceReceipts, bootstrapAt);
  const grantedPolicySha256 = await grantDiscoveryAdmissionPolicy(
    driver, envelope.admission_policy, envelope.approval.approved_by, envelope.approval.approved_at,
  );
  if (grantedPolicySha256 !== envelope.target.policy_sha256) throw new Error("activation_admission_policy_hash_mismatch");
  const deploy = await runCommand("node", ["scripts/deploy-worker.mjs", "--activation-envelope-sha256", activationSha256,
    "--source-content-sha256", envelope.target.source_content_sha256,
    "--candidate-bundle-sha256", envelope.target.candidate_bundle_sha256], cwd);
  if (deploy.code !== 0) throw new Error("activation_worker_deploy_failed");
  await verifyDeployedPilotWorker(envelope, fetchImpl);
  await assertPilotSourceReceiptsSynced(driver, sourceReceipts, envelope.target.source_receipts_sha256);
  const now = (dependencies.now ?? (() => new Date()))();
  assertPilotCollectionTime(envelope, now, 30_000);
  const provisionalDeadline = new Date(pilotCollectionDeadlineMs(envelope, now.getTime())).toISOString();
  const pilotOwner = randomUUID();
  let stop = true;
  try {
    await setPilotWindowActive(driver, activationSha256, activationSha256,
      envelope.target.policy_sha256, true, provisionalDeadline, now.toISOString());
    const [control] = await driver.query<{ stopped: number; admission_policy_sha256: string }>(
      "SELECT stopped, admission_policy_sha256 FROM discovery_control WHERE id=1",
    );
    if (!control || control.stopped || control.admission_policy_sha256 !== envelope.target.policy_sha256) {
      throw new Error("activation_controls_or_policy_not_ready");
    }
    const enabled = await driver.run(
      `UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, updated_at=?
       WHERE id=1 AND stopped=0 AND admission_policy_sha256=?`,
      [now.toISOString(), envelope.target.policy_sha256],
    );
    if (enabled.changes !== 1) throw new Error("activation_controls_enable_failed");
    await assertPilotActivationControl(driver, envelope);
    const result = await runCadencedDiscoveryPilot({
      driver,
      envelope,
      activationSha256,
      owner: pilotOwner,
      sourceReceipts,
      manifestEntries: dependencies.manifestEntries ?? inputs.manifestEntries,
      manifestPath: "manifest/boards.json",
      fixtures: dependencies.fixtures ?? false,
      transport: dependencies.transport,
      collectors: dependencies.collectors,
      verifyCandidate: dependencies.verifyCandidate,
      verificationTransport: dependencies.verificationTransport,
      verificationHostPacer: dependencies.verificationHostPacer,
      ...(dependencies.now ? { now: dependencies.now } : {}),
      ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
    });
    stop = result.state !== "completed";
    writeOutput(`${JSON.stringify(result, null, 2)}\n`);
    return result.state === "completed" ? 0 : 1;
  } finally {
    await finalizePilotWindow({
      driver,
      envelope,
      activationSha256,
      at: (dependencies.now ?? (() => new Date()))().toISOString(),
      stop,
      expectedPilotOwner: pilotOwner,
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const main = async () => {
    const argv = process.argv.slice(2);
    const args = parsePilotArgs(argv);
    let disarm = () => undefined as void;
    if (!args.help) {
      const bytes = await readFile(args.envelopePath!);
      if (createHash("sha256").update(bytes).digest("hex") !== process.env[ENVELOPE_HASH_ENV]?.toLowerCase()) {
        throw new Error("activation_envelope_hash_not_explicitly_approved");
      }
      const envelope = parseDiscoveryPilotEnvelope(JSON.parse(bytes.toString("utf8")));
      if (envelope.format === "gji.discovery.pilot.v4" && process.env.GJI_LIVE_PILOT_PROCESS_GROUP !== "owned") {
        throw new Error("activation_supervised_process_group_required");
      }
      disarm = armPilotCollectionWatchdog(envelope, envelope.format === "gji.discovery.pilot.v4");
    }
    try { return await runRemoteDiscoveryPilot(argv); }
    finally { disarm(); }
  };
  main().then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`discovery:pilot failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
