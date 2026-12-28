import { createHash, randomUUID } from "node:crypto";
import { inlineSqlParams, type D1Driver, type D1Statement, type D1RunResult } from "../db/d1-driver";
import { loadManifest, type ManifestBoard } from "../ingest/manifest";
import { loadSourceReceipts, parseSourceReceipt } from "./sources";
import { runOneDiscoveryOperation, runScheduledLocalCycle, type ScheduledCycleResult } from "./scheduler";
import {
  canonicalJson,
  loadReviewedSourceReceipts,
  OPERATION_CLIENT_LIMIT_PER_MINUTE,
  OPERATION_GLOBAL_LIMIT_PER_MINUTE,
  sha256,
} from "./operations";
import { collectionGate } from "./sources";
import { assertLaunchRegistryIntegrity } from "./launch-registry";
import { DISCOVERY_ADMISSION_POLICY_VERSION, validateAdmissionPolicy, type CandidateBoardVerifier, type DiscoveryAdmissionPolicy } from "./admission";
import { WIKIDATA_EMPLOYER_SOURCE_ID, type DiscoveryTransport, type SourceCollector } from "./collectors";
import type { SourceReceipt } from "./types";
import { MeteredPilotD1Driver, PILOT_D1_EMERGENCY_RESERVE } from "./pilot-meter";
import { assertPilotCollectionTime, pilotCollectionDeadlineMs } from "./pilot-deadline";

export const PILOT_WORKER_URL = "https://general-jobs-index.lpbangun.workers.dev";
export const PILOT_DATABASE_NAME = "general-jobs-index";
const PILOT_LEASE_MS = 300_000;
const MAX_WINDOW_SECONDS = 7 * 24 * 60 * 60;
const MAX_CYCLES = 10_000;
const MAX_OPERATIONS_PER_TICK = 1;
const MAX_OPERATION_REQUESTS = 24;
const MAX_OPERATION_BYTES = 10_000_000;
const MAX_OPERATION_RUNTIME_MS = 40_000;
const MAX_OPERATION_CANDIDATES = 500;
export const PILOT_D1_BOOTSTRAP_CALLS = 5;
export const PILOT_D1_BOOTSTRAP_COMMAND_BYTES = 16_384;
export const PILOT_D1_BOOTSTRAP_RESULT_BYTES = 32_768;
export const PILOT_D1_MIN_TOTAL_RESULT_BYTES = 131_072;

export const PILOT_AUTHORIZED_ACTIONS = [
  "apply_schema", "sync_source_receipts", "grant_admission_policy", "deploy_worker", "enable_controls", "run_pilot",
] as const;

export type DiscoveryPilotEnvelope = {
  format: "gji.discovery.pilot.v3" | "gji.discovery.pilot.v4";
  approval: { status: "approved"; reference: string; approved_by: string; approved_at: string };
  actions: typeof PILOT_AUTHORIZED_ACTIONS;
  admission_policy: DiscoveryAdmissionPolicy;
  supplemental_source_receipts: SourceReceipt[];
  target: {
    account_id: string;
    database_name: string;
    database_id: string;
    worker_url: string;
    base_git_sha: string;
    source_content_sha256: string;
    candidate_bundle_sha256: string;
    policy_sha256: string;
    source_receipts_sha256: string;
  };
  window: {
    duration_seconds: number; interval_seconds: number; max_cycles: number;
    /** Required only by the strict v4 parser; v3 may not supply these keys. */
    hard_deadline_at?: string; cleanup_reserve_seconds?: number;
  };
  budgets: {
    max_requests_per_cycle: number;
    max_bytes_per_cycle: number;
    max_runtime_ms: number;
    max_candidates_per_cycle: number;
    max_operations_per_tick: number;
    max_total_requests: number;
    max_total_bytes: number;
    max_total_runtime_ms: number;
    max_total_candidates: number;
    max_total_admissions: number;
    max_total_operations: number;
    max_remote_db_calls: number;
    max_remote_db_command_bytes: number;
    max_remote_db_result_bytes: number;
    max_client_requests_per_minute: number;
    max_global_requests_per_minute: number;
    max_concurrent_pilots: number;
    max_concurrent_operations: number;
    max_concurrent_requests_per_host: number;
    max_host_requests_per_second: number;
    max_storage_bytes: number;
    max_retained_candidates: number;
    max_retained_admissions: number;
    max_retained_denials: number;
    max_retained_operations: number;
    max_retained_cycles: number;
    max_retained_signals: number;
    max_retained_size_evidence: number;
  };
};

export type DiscoveryPilotResult = {
  state: "completed" | "stopped" | "expired" | "failed";
  activation_sha256: string;
  started_at: string;
  deadline_at: string;
  cycles: ScheduledCycleResult[];
  operations: Array<{ operation_id: string; state: string; requests: number; bytes: number }>;
  total_requests: number;
  total_bytes: number;
  total_runtime_ms: number;
  total_candidates: number;
  total_admissions: number;
  reserved_requests: number;
  reserved_bytes: number;
  reserved_runtime_ms: number;
  logical_storage_bytes: number;
  remote_db_calls: number;
  remote_db_command_bytes: number;
  remote_db_result_bytes: number;
  billing_cost_usd: null;
  billing_cost_status: "unknown";
  error: string | null;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).every((key) => expected.includes(key)) &&
    expected.every((key) => Object.hasOwn(value, key));
}

function boundedInteger(value: unknown, low: number, high: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= low && value <= high;
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

export function parseDiscoveryPilotEnvelope(raw: unknown): DiscoveryPilotEnvelope {
  const value = object(raw);
  const approval = object(value?.approval);
  const target = object(value?.target);
  const window = object(value?.window);
  const budgets = object(value?.budgets);
  const rawPolicy = object(value?.admission_policy);
  const targetKeys = ["account_id", "database_name", "database_id", "worker_url", "base_git_sha",
    "source_content_sha256", "candidate_bundle_sha256", "policy_sha256", "source_receipts_sha256"];
  const budgetKeys = ["max_requests_per_cycle", "max_bytes_per_cycle", "max_runtime_ms",
    "max_candidates_per_cycle", "max_operations_per_tick", "max_total_requests", "max_total_bytes",
    "max_total_runtime_ms", "max_total_candidates", "max_total_admissions", "max_total_operations",
    "max_remote_db_calls", "max_remote_db_command_bytes", "max_remote_db_result_bytes",
    "max_client_requests_per_minute", "max_global_requests_per_minute", "max_concurrent_pilots",
    "max_concurrent_operations", "max_concurrent_requests_per_host", "max_host_requests_per_second",
    "max_storage_bytes", "max_retained_candidates",
    "max_retained_admissions", "max_retained_denials", "max_retained_operations", "max_retained_cycles",
    "max_retained_signals", "max_retained_size_evidence"];
  if (!value || !approval || !target || !window || !budgets || !rawPolicy ||
      !exactKeys(value, ["format", "approval", "actions", "admission_policy", "supplemental_source_receipts", "target", "window", "budgets"]) ||
      !exactKeys(approval, ["status", "reference", "approved_by", "approved_at"]) ||
      !exactKeys(target, targetKeys) || !exactKeys(window, value.format === "gji.discovery.pilot.v4"
        ? ["duration_seconds", "interval_seconds", "max_cycles", "hard_deadline_at", "cleanup_reserve_seconds"]
        : ["duration_seconds", "interval_seconds", "max_cycles"]) ||
      !exactKeys(budgets, budgetKeys) || !Array.isArray(value.actions) ||
      canonicalJson(value.actions) !== canonicalJson(PILOT_AUTHORIZED_ACTIONS)) {
    throw new Error("activation_envelope_shape_invalid");
  }
  if ((value.format !== "gji.discovery.pilot.v3" && value.format !== "gji.discovery.pilot.v4") || approval.status !== "approved" ||
      typeof approval.reference !== "string" || !approval.reference.trim() || approval.reference.length > 256 ||
      typeof approval.approved_by !== "string" || !approval.approved_by.trim() || approval.approved_by.length > 128 ||
      !timestamp(approval.approved_at)) throw new Error("activation_envelope_approval_invalid");
  const policy = validateAdmissionPolicy(rawPolicy);
  const policySha256 = createHash("sha256").update(canonicalJson(policy)).digest("hex");
  if (policy.version !== DISCOVERY_ADMISSION_POLICY_VERSION || policySha256 !== target.policy_sha256) {
    throw new Error("activation_admission_policy_hash_mismatch");
  }
  const supplementalSourceReceipts = parseSupplementalSourceReceipts(value.supplemental_source_receipts);
  if (supplementalSourceReceipts.some((receipt) => !policy.permitted_sources.includes(receipt.source_id))) {
    throw new Error("activation_supplemental_source_not_permitted");
  }
  if (supplementalSourceReceipts.some((receipt) => !timestamp(receipt.reviewed_at) ||
      !receipt.reviewed_by || receipt.reviewed_by.length > 128 ||
      Date.parse(receipt.reviewed_at) > Date.parse(String(approval.approved_at)))) {
    throw new Error("activation_supplemental_source_approval_invalid");
  }
  if (typeof target.account_id !== "string" || !/^[a-f0-9]{32}$/i.test(target.account_id) ||
      target.database_name !== PILOT_DATABASE_NAME || typeof target.database_id !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(target.database_id) || target.worker_url !== PILOT_WORKER_URL ||
      typeof target.base_git_sha !== "string" || !/^[a-f0-9]{40}$/i.test(target.base_git_sha) ||
      typeof target.source_content_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(target.source_content_sha256) ||
      typeof target.candidate_bundle_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(target.candidate_bundle_sha256) ||
      typeof target.policy_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(target.policy_sha256) ||
      typeof target.source_receipts_sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(target.source_receipts_sha256)) {
    throw new Error("activation_envelope_target_invalid");
  }
  if (!boundedInteger(window.duration_seconds, 300, MAX_WINDOW_SECONDS) ||
      !boundedInteger(window.interval_seconds, 300, MAX_WINDOW_SECONDS) ||
      !boundedInteger(window.max_cycles, 1, MAX_CYCLES) ||
      (window.max_cycles - 1) * window.interval_seconds >= window.duration_seconds) {
    throw new Error("activation_envelope_window_invalid");
  }
  if (value.format === "gji.discovery.pilot.v4" &&
      (!timestamp(window.hard_deadline_at) ||
       ![window.hard_deadline_at, window.hard_deadline_at.replace(/Z$/, ".000Z")].includes(new Date(window.hard_deadline_at).toISOString()) ||
       !boundedInteger(window.cleanup_reserve_seconds, 360, 3_600) ||
       Date.parse(window.hard_deadline_at) - window.cleanup_reserve_seconds * 1_000 <= Date.parse(approval.approved_at))) {
    throw new Error("activation_absolute_deadline_invalid");
  }
  const perRequests = budgets.max_requests_per_cycle;
  const perBytes = budgets.max_bytes_per_cycle;
  const perRuntime = budgets.max_runtime_ms;
  const perCandidates = budgets.max_candidates_per_cycle;
  const operationsPerTick = budgets.max_operations_per_tick;
  if (!boundedInteger(perRequests, 1, 2_000) || !boundedInteger(perBytes, 1, 250_000_000) ||
      !boundedInteger(perRuntime, 1_000, 3_000_000) || !boundedInteger(perCandidates, 1, 1_000) ||
      !boundedInteger(operationsPerTick, 0, MAX_OPERATIONS_PER_TICK) ||
      (operationsPerTick > 0 && (perRequests < 2 || perBytes < 2 || perRuntime < 2_000)) ||
      !boundedInteger(budgets.max_total_requests, 1, 20_000_000) ||
      !boundedInteger(budgets.max_total_bytes, 1, 10_000_000_000) ||
      !boundedInteger(budgets.max_total_runtime_ms, 1_000, MAX_WINDOW_SECONDS * 1_000) ||
      !boundedInteger(budgets.max_total_candidates, 1, 10_000_000) ||
      !boundedInteger(budgets.max_total_admissions, 1, 30_000) ||
      !boundedInteger(budgets.max_total_operations, 0, MAX_CYCLES) ||
      !boundedInteger(budgets.max_remote_db_calls, PILOT_D1_BOOTSTRAP_CALLS, 1_000_000) ||
      !boundedInteger(budgets.max_remote_db_command_bytes, PILOT_D1_BOOTSTRAP_COMMAND_BYTES, 1_000_000_000) ||
      !boundedInteger(budgets.max_remote_db_result_bytes, PILOT_D1_MIN_TOTAL_RESULT_BYTES, 10_000_000_000) ||
      !boundedInteger(budgets.max_client_requests_per_minute, 1, OPERATION_CLIENT_LIMIT_PER_MINUTE) ||
      !boundedInteger(budgets.max_global_requests_per_minute, 1, OPERATION_GLOBAL_LIMIT_PER_MINUTE) ||
      budgets.max_concurrent_pilots !== 1 || budgets.max_concurrent_operations !== 1 ||
      budgets.max_concurrent_requests_per_host !== 1 ||
      typeof budgets.max_host_requests_per_second !== "number" ||
      !Number.isFinite(budgets.max_host_requests_per_second) || budgets.max_host_requests_per_second <= 0 ||
      budgets.max_host_requests_per_second > 1 ||
      !boundedInteger(budgets.max_storage_bytes, 1, 1_000_000_000) ||
      !boundedInteger(budgets.max_retained_candidates, 1, 100_000) ||
      !boundedInteger(budgets.max_retained_admissions, 1, 100_000) ||
      !boundedInteger(budgets.max_retained_denials, 1, 100_000) ||
      !boundedInteger(budgets.max_retained_operations, 1, 10_000) ||
      !boundedInteger(budgets.max_retained_cycles, 1, 10_000) ||
      !boundedInteger(budgets.max_retained_signals, 1, 100_000) ||
      !boundedInteger(budgets.max_retained_size_evidence, 1, 10_000) ||
      budgets.max_total_requests > perRequests * window.max_cycles ||
      budgets.max_total_bytes > perBytes * window.max_cycles ||
      budgets.max_total_runtime_ms > perRuntime * window.max_cycles ||
      budgets.max_total_candidates > perCandidates * window.max_cycles ||
      budgets.max_total_operations > operationsPerTick * window.max_cycles) {
    throw new Error("activation_envelope_budget_invalid");
  }
  return {
    ...(value as unknown as Omit<DiscoveryPilotEnvelope, "admission_policy" | "supplemental_source_receipts">),
    admission_policy: policy,
    supplemental_source_receipts: supplementalSourceReceipts,
  };
}

const SUPPLEMENTAL_RECEIPT_KEYS = ["source_id", "kind", "url", "robots_url", "terms_url", "access_mode", "reviewed_by", "reviewed_at"] as const;

function parseSupplementalSourceReceipts(raw: unknown): SourceReceipt[] {
  if (!Array.isArray(raw) || raw.length > 1) throw new Error("activation_supplemental_source_receipts_invalid");
  return raw.map((entry, index) => {
    const value = object(entry);
    if (!value || !exactKeys(value, SUPPLEMENTAL_RECEIPT_KEYS)) {
      throw new Error("activation_supplemental_source_receipt_shape_invalid");
    }
    const receipt = parseSourceReceipt(value, index);
    if (receipt.source_id !== WIKIDATA_EMPLOYER_SOURCE_ID || receipt.kind !== "sector_directory" ||
        receipt.url !== "https://query.wikidata.org/sparql" ||
        receipt.robots_url !== "https://query.wikidata.org/robots.txt" ||
        receipt.terms_url !== "https://www.wikidata.org/wiki/Wikidata:Terms_of_Use" ||
        receipt.access_mode !== "public_page" || !receipt.reviewed_by || !receipt.reviewed_at) {
      throw new Error("activation_supplemental_source_receipt_unapproved");
    }
    return receipt;
  });
}

export function mergePilotSourceReceipts(
  baseline: readonly SourceReceipt[],
  supplemental: readonly SourceReceipt[],
): SourceReceipt[] {
  const merged = [...baseline, ...supplemental];
  const ids = new Set<string>();
  for (const receipt of merged) {
    if (ids.has(receipt.source_id)) throw new Error("activation_source_receipt_id_duplicate");
    ids.add(receipt.source_id);
  }
  return merged;
}

export function configuredD1Target(wranglerToml: string): { database_name: string; database_id: string } {
  const markers = [...wranglerToml.matchAll(/^\[\[d1_databases\]\]\s*$/gm)];
  const targets = markers.map((marker, index) => {
    const start = marker.index! + marker[0].length;
    const next = markers[index + 1]?.index ?? wranglerToml.slice(start).search(/^\[/m) + start;
    const end = next >= start ? next : wranglerToml.length;
    const block = wranglerToml.slice(start, end);
    const name = block.match(/^\s*database_name\s*=\s*"([^"]+)"\s*$/m)?.[1];
    const id = block.match(/^\s*database_id\s*=\s*"([^"]+)"\s*$/m)?.[1];
    return name && id ? { database_name: name, database_id: id } : null;
  }).filter((entry): entry is { database_name: string; database_id: string } => entry !== null);
  if (targets.length !== 1) throw new Error("activation_wrangler_d1_binding_ambiguous");
  return targets[0]!;
}

function json(value: string, errorCode: string): unknown {
  try { return JSON.parse(value) as unknown; } catch { throw new Error(errorCode); }
}

export function verifyWhoamiAccount(raw: unknown, expectedAccountId: string): void {
  const response = object(raw);
  if (response?.loggedIn !== true || !Array.isArray(response.accounts)) throw new Error("activation_wrangler_auth_missing");
  const found = response.accounts.some((entry) => object(entry)?.id === expectedAccountId);
  if (!found) throw new Error("activation_wrangler_account_mismatch");
}

export function verifyD1DatabaseList(raw: unknown, expected: { database_name: string; database_id: string }): void {
  if (!Array.isArray(raw)) throw new Error("activation_d1_list_invalid");
  const found = raw.some((item) => {
    const entry = object(item);
    return entry?.name === expected.database_name &&
      (entry.uuid === expected.database_id || entry.database_id === expected.database_id || entry.id === expected.database_id);
  });
  if (!found) throw new Error("activation_d1_target_mismatch");
}

export function verifyWorkerIdentity(raw: unknown, expected: DiscoveryPilotEnvelope["target"]): void {
  const envelope = object(raw);
  // The public coverage route envelopes CoveragePayload directly as data.
  const coverage = object(envelope?.data);
  if (coverage?.deployed_sha !== expected.base_git_sha ||
      coverage?.deployed_content_sha256 !== expected.source_content_sha256 ||
      coverage?.deployed_bundle_sha256 !== expected.candidate_bundle_sha256) {
    throw new Error("activation_worker_identity_mismatch");
  }
}

export type PilotCommandResult = { code: number; stdout: string; stderr: string };
export type PilotCommand = (command: string, args: readonly string[], cwd: string) => Promise<PilotCommandResult>;

export type RemotePilotPreflight = {
  cwd: string;
  wranglerToml: string;
  runCommand: PilotCommand;
  fetchImpl: typeof fetch;
  skipWorkerCheck?: boolean;
};

export async function verifyRemotePilotTarget(
  envelope: DiscoveryPilotEnvelope,
  dependencies: RemotePilotPreflight,
): Promise<void> {
  const configured = configuredD1Target(dependencies.wranglerToml);
  if (configured.database_name !== envelope.target.database_name || configured.database_id !== envelope.target.database_id) {
    throw new Error("activation_wrangler_d1_binding_mismatch");
  }
  const head = await dependencies.runCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"], dependencies.cwd);
  if (head.code !== 0 || head.stdout.trim().toLowerCase() !== envelope.target.base_git_sha.toLowerCase()) {
    throw new Error("activation_candidate_base_sha_mismatch");
  }
  const candidate = await dependencies.runCommand("pnpm", ["candidate:identity"], dependencies.cwd);
  if (candidate.code !== 0) throw new Error("activation_candidate_identity_build_failed");
  const identity = object(json(candidate.stdout, "activation_candidate_identity_json_invalid"));
  if (identity?.identity_kind !== "gji.candidate.identity.v3" ||
      identity.base_git_sha !== envelope.target.base_git_sha ||
      identity.source_content_sha256 !== envelope.target.source_content_sha256 ||
      identity.candidate_bundle_sha256 !== envelope.target.candidate_bundle_sha256) {
    throw new Error("activation_candidate_content_mismatch");
  }
  const whoami = await dependencies.runCommand("wrangler", ["whoami", "--json"], dependencies.cwd);
  if (whoami.code !== 0) throw new Error("activation_wrangler_auth_check_failed");
  verifyWhoamiAccount(json(whoami.stdout, "activation_wrangler_auth_json_invalid"), envelope.target.account_id);
  const databases = await dependencies.runCommand("wrangler", ["d1", "list", "--json"], dependencies.cwd);
  if (databases.code !== 0) throw new Error("activation_d1_list_failed");
  verifyD1DatabaseList(json(databases.stdout, "activation_d1_list_json_invalid"), configured);
  if (!dependencies.skipWorkerCheck) await verifyDeployedPilotWorker(envelope, dependencies.fetchImpl);
}

export async function verifyDeployedPilotWorker(
  envelope: DiscoveryPilotEnvelope,
  fetchImpl: typeof fetch,
): Promise<void> {
  const coverageUrl = new URL("/api/v1/coverage", envelope.target.worker_url);
  const response = await fetchImpl(coverageUrl, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 200) throw new Error("activation_worker_health_check_failed");
  verifyWorkerIdentity(await response.json() as unknown, envelope.target);
}

async function pilotControl(driver: D1Driver): Promise<{
  automation_enabled: number;
  admission_enabled: number;
  stopped: number;
  max_requests: number;
  max_bytes: number;
  max_runtime_ms: number;
  max_candidates: number;
  max_retained_operations: number;
  max_retained_cycles: number;
  max_retained_candidates: number;
  max_retained_signals: number;
  max_retained_size_evidence: number;
  admission_policy_sha256: string;
}> {
  const [control] = await driver.query<{
    automation_enabled: number; admission_enabled: number; stopped: number;
    max_requests: number; max_bytes: number; max_runtime_ms: number; max_candidates: number;
    max_retained_operations: number; max_retained_cycles: number; max_retained_candidates: number;
    max_retained_signals: number; max_retained_size_evidence: number;
    admission_policy_sha256: string;
  }>("SELECT * FROM discovery_control WHERE id=1");
  if (!control || !control.automation_enabled || !control.admission_enabled || control.stopped ||
      !/^[a-f0-9]{64}$/i.test(control.admission_policy_sha256)) {
    throw new Error("activation_durable_control_not_enabled");
  }
  const [grant] = await driver.query<{ revoked_at: string | null }>(
    "SELECT revoked_at FROM discovery_policy_grants WHERE policy_sha256=?",
    [control.admission_policy_sha256],
  );
  if (!grant || grant.revoked_at !== null) throw new Error("activation_policy_grant_inactive");
  return control;
}

function iso(clock: () => Date): string { return clock().toISOString(); }

export async function sourceReceiptSetSha256(sourceReceipts: readonly SourceReceipt[]): Promise<string> {
  const ordered = [...sourceReceipts].sort((left, right) => left.source_id.localeCompare(right.source_id));
  return sha256(canonicalJson(ordered));
}

export async function assertPilotSourceReceiptsSynced(
  driver: D1Driver,
  sourceReceipts: readonly SourceReceipt[],
  expectedSetSha256?: string,
): Promise<void> {
  if (expectedSetSha256 && await sourceReceiptSetSha256(sourceReceipts) !== expectedSetSha256) {
    throw new Error("activation_source_receipt_set_hash_mismatch");
  }
  const requested = sourceReceipts.filter((receipt) => collectionGate(receipt).collect);
  const reviewed = await loadReviewedSourceReceipts(driver, requested.map((receipt) => receipt.source_id));
  if (reviewed.refusals.length || reviewed.receipts.length !== requested.length) {
    throw new Error("activation_source_receipts_not_synced");
  }
  const byId = new Map(reviewed.receipts.map((receipt) => [receipt.source_id, receipt]));
  if (requested.some((receipt) => canonicalJson(receipt) !== canonicalJson(byId.get(receipt.source_id)))) {
    throw new Error("activation_source_receipt_mismatch");
  }
}

export async function assertPilotActivationControl(
  driver: D1Driver,
  envelope: DiscoveryPilotEnvelope,
): Promise<void> {
  await assertLaunchRegistryIntegrity(driver);
  const control = await pilotControl(driver);
  if (control.admission_policy_sha256 !== envelope.target.policy_sha256) {
    throw new Error("activation_policy_hash_mismatch");
  }
  const [grant] = await driver.query<{
    policy_version: string; policy_json: string; revoked_at: string | null;
  }>(
    "SELECT policy_version, policy_json, revoked_at FROM discovery_policy_grants WHERE policy_sha256=?",
    [envelope.target.policy_sha256],
  );
  let grantedPolicy: DiscoveryAdmissionPolicy | null = null;
  try { if (grant) grantedPolicy = validateAdmissionPolicy(JSON.parse(grant.policy_json)); } catch { /* fail closed below */ }
  if (!grant || grant.revoked_at !== null || !grantedPolicy ||
      grant.policy_version !== grantedPolicy.version ||
      await sha256(canonicalJson(grantedPolicy)) !== envelope.target.policy_sha256 ||
      canonicalJson(grantedPolicy) !== canonicalJson(envelope.admission_policy)) {
    throw new Error("activation_policy_grant_inactive");
  }
  if (envelope.budgets.max_requests_per_cycle > control.max_requests ||
      envelope.budgets.max_bytes_per_cycle > control.max_bytes ||
      envelope.budgets.max_runtime_ms > control.max_runtime_ms ||
      envelope.budgets.max_candidates_per_cycle > control.max_candidates ||
      envelope.budgets.max_retained_operations > control.max_retained_operations ||
      envelope.budgets.max_retained_cycles > control.max_retained_cycles ||
      envelope.budgets.max_retained_candidates > control.max_retained_candidates ||
      envelope.budgets.max_retained_signals > control.max_retained_signals ||
      envelope.budgets.max_retained_size_evidence > control.max_retained_size_evidence) {
    throw new Error("activation_budget_exceeds_durable_control");
  }
}

type PilotBudgetRow = {
  activation_sha256: string; envelope_sha256: string; policy_sha256: string; source_receipts_sha256: string;
  max_total_requests: number; max_total_bytes: number; max_total_runtime_ms: number;
  max_total_candidates: number; max_total_admissions: number; max_total_operations: number;
  max_remote_db_calls: number; max_remote_db_command_bytes: number; max_remote_db_result_bytes: number;
  max_client_requests_per_minute: number; max_global_requests_per_minute: number;
  max_concurrent_pilots: number; max_concurrent_operations: number; max_concurrent_requests_per_host: number;
  max_host_requests_per_second: number; max_storage_bytes: number;
  max_retained_candidates: number; max_retained_admissions: number; max_retained_denials: number;
  max_retained_operations: number; max_retained_cycles: number; max_retained_signals: number;
  max_retained_size_evidence: number; used_requests: number; used_bytes: number; used_runtime_ms: number;
  used_candidates: number; used_admissions: number; used_operations: number;
  used_remote_db_calls: number; used_remote_db_command_bytes: number; used_remote_db_result_bytes: number;
  reserved_requests: number; reserved_bytes: number; reserved_runtime_ms: number;
  reserved_candidates: number; reserved_admissions: number; reserved_operations: number;
  current_ordinal: number; window_active: number; window_deadline_at: string | null;
  operation_state: number; operation_requests: number; operation_bytes: number;
  operation_runtime_ms: number; operation_candidates: number; operation_admissions: number; operation_count: number;
  logical_storage_bytes: number; updated_at: string;
  emergency_reserve_booked: number;
};

type PilotStorageSnapshot = {
  candidates: number; admissions: number; denials: number; operations: number;
  cycles: number; signals: number; size_evidence: number; bytes: number;
};

const PILOT_STORAGE_TEXT_COLUMNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["jobs", ["id", "external_id", "provider", "source_id", "board_id", "title", "summary", "description", "location", "remote_status", "employment_type", "role_family", "compensation", "canonical_url", "apply_url", "raw_url", "source", "discovery_channel", "status", "closed_at", "published_at", "source_updated_at", "first_seen_at", "last_seen_at", "last_verified_at", "sector", "geography_status", "evidence_url", "parser_version", "snapshot_run_id", "created_at", "updated_at"]],
  ["job_observations", ["id", "job_id", "provider", "source_id", "external_id", "canonical_url", "normalized_canonical_url", "title", "location", "employment_type", "description", "summary", "published_at", "status", "first_seen_at", "last_seen_at", "last_verified_at", "closed_at", "raw_url", "evidence_url", "parser_version", "snapshot_run_id", "match_method"]],
  ["changes", ["id", "entity_type", "entity_id", "change_type", "title", "description", "occurred_at", "source_url"]],
  ["signals", ["id", "source_id", "source_kind", "evidence_url", "employer", "domain", "sector", "role_function", "summary", "collected_at", "payload_json"]],
  ["promotions", ["id", "signal_id", "board_id", "employer", "domain", "provider", "decision", "decided_at", "evidence_url"]],
  ["refresh_runs", ["run_key", "requested_at", "completed_at", "status", "response_json"]],
  ["board_sources", ["id", "board_id", "provider", "employer", "domain", "careers_url", "sector", "review_status", "discovery_status", "first_discovered_at", "last_attempted_at", "last_successful_at", "last_error", "review_notes", "quarantine_snapshot_id", "quarantine_application_id"]],
  ["ingestion_runs", ["run_key", "started_at", "completed_at", "status", "metrics_json"]],
  ["board_runs", ["run_key", "board_id", "status", "error", "completed_at"]],
  ["fragile_job_misses", ["job_id", "source_id", "first_miss_at", "last_miss_at", "last_run_id"]],
  ["canonical_source_snapshots", ["id", "run_id", "source_id", "provider", "captured_at", "parser_version", "status", "fingerprint", "quarantine_reason", "board_id"]],
  ["canonical_snapshot_members", ["snapshot_id", "external_id", "kind"]],
  ["canonical_snapshot_applications", ["idempotency_key", "snapshot_id", "source_id", "provider", "board_id", "status", "reason", "original_fingerprint", "fresh_fingerprint", "requested_at", "completed_at", "error"]],
  ["discovery_source_receipts", ["source_id", "receipt_json", "receipt_sha256", "access_mode", "reviewed_at", "synced_at"]],
  ["discovery_operations", ["operation_id", "client_hash", "idempotency_hash", "request_hash", "request_json", "state", "stage", "checkpoint_json", "result_json", "refusals_json", "lease_until", "lease_token", "created_at", "updated_at", "completed_at"]],
  ["discovery_http_request_attempts", ["attempt_id", "client_hash", "attempted_at"]],
  ["discovery_candidates", ["candidate_id", "lead_id", "source_id", "evidence_url", "employer", "domain", "sector", "provider", "board_id", "careers_url", "resolution_state", "verification_state", "admission_state", "verification_retry_at", "evidence_json", "first_seen_at", "last_seen_at"]],
  ["discovery_admission_denials", ["provider", "board_id", "source_id", "denied_at", "policy_sha256", "evidence_json"]],
  ["discovery_host_cooldowns", ["hostname", "cooldown_until", "observed_at", "policy_sha256"]],
  ["discovery_board_receipts", ["provider", "board_id", "employer", "domain", "careers_url", "receipt_json", "receipt_sha256", "receipt_origin", "policy_sha256", "reviewed_by", "reviewed_at", "review_status"]],
  ["discovery_policy_grants", ["policy_sha256", "policy_version", "policy_json", "approved_by", "approved_at", "revoked_at"]],
  ["discovery_admissions", ["provider", "board_id", "employer_domain", "cohort", "source_id", "receipt_json", "receipt_sha256", "policy_version", "admitted_at"]],
  ["employer_size_evidence", ["evidence_id", "employer_domain", "evidence_url", "source_id", "evidence_kind", "source_text", "receipt_sha256", "observed_at"]],
  ["discovery_cycles", ["cycle_key", "state", "started_at", "updated_at", "completed_at", "checkpoint_json", "metrics_json", "error"]],
  ["discovery_control", ["admission_policy_sha256", "admission_candidate_cursor"]],
  ["discovery_scheduler_lock", ["cycle_key", "owner", "lease_until"]],
  ["discovery_pilot_lock", ["activation_sha256", "owner", "lease_until", "started_at", "deadline_at"]],
  ["discovery_pilot_budget", ["activation_sha256", "envelope_sha256", "policy_sha256", "source_receipts_sha256", "window_deadline_at", "updated_at"]],
  ["discovery_launch_registry", ["employer_key", "domain_key"]],
  ["discovery_launch_registry_metadata", ["review_status", "manifest_sha256", "employer_key", "domain_key"]],
];

const MAX_PERSISTED_CONTENT_BYTES_PER_FETCH_BYTE = 8;

function pilotStorageByteSelects(): string {
  return PILOT_STORAGE_TEXT_COLUMNS.map(([table, columns]) => {
    const rowBytes = columns.map((column) => `COALESCE(length(CAST(${column} AS BLOB)),0)`).join("+");
    return `COALESCE((SELECT SUM(${rowBytes}) FROM ${table}),0) AS storage_bytes_${table}`;
  }).join(",\n    ");
}

async function pilotStorageSnapshot(driver: D1Driver): Promise<PilotStorageSnapshot> {
  const [row] = await driver.query<Record<string, number>>(`SELECT
    (SELECT COUNT(*) FROM discovery_candidates) AS candidates,
    (SELECT COUNT(*) FROM discovery_admissions) AS admissions,
    (SELECT COUNT(*) FROM discovery_admission_denials) AS denials,
    (SELECT COUNT(*) FROM discovery_operations) AS operations,
    (SELECT COUNT(*) FROM discovery_cycles) AS cycles,
    (SELECT COUNT(*) FROM signals) AS signals,
    (SELECT COUNT(*) FROM employer_size_evidence) AS size_evidence,
    ${pilotStorageByteSelects()}`);
  if (!row) throw new Error("activation_storage_measurement_unavailable");
  return {
    candidates: Number(row.candidates),
    admissions: Number(row.admissions),
    denials: Number(row.denials),
    operations: Number(row.operations),
    cycles: Number(row.cycles),
    signals: Number(row.signals),
    size_evidence: Number(row.size_evidence),
    bytes: PILOT_STORAGE_TEXT_COLUMNS.reduce((total, [table]) => total + Number(row[`storage_bytes_${table}`] ?? 0), 0),
  };
}

async function ensurePilotStorageHeadroom(
  driver: D1Driver,
  envelope: DiscoveryPilotEnvelope,
  maximumAdmissions: number,
): Promise<PilotStorageSnapshot> {
  const storage = await pilotStorageSnapshot(driver);
  const budget = envelope.budgets;
  if (storage.candidates + budget.max_candidates_per_cycle > budget.max_retained_candidates ||
      storage.admissions + maximumAdmissions > budget.max_retained_admissions ||
      storage.denials + budget.max_candidates_per_cycle > budget.max_retained_denials ||
      storage.operations > budget.max_retained_operations ||
      storage.cycles + 1 > budget.max_retained_cycles ||
      storage.signals + budget.max_candidates_per_cycle > budget.max_retained_signals ||
      storage.size_evidence > budget.max_retained_size_evidence ||
      storage.bytes > budget.max_storage_bytes ||
      storage.bytes + budget.max_bytes_per_cycle * MAX_PERSISTED_CONTENT_BYTES_PER_FETCH_BYTE > budget.max_storage_bytes) {
    throw new Error("activation_retained_storage_budget_exhausted");
  }
  return storage;
}

function pilotBudgetValues(envelope: DiscoveryPilotEnvelope, activationSha256: string, updatedAt: string): unknown[] {
  const b = envelope.budgets;
  return [activationSha256, activationSha256, envelope.target.policy_sha256, envelope.target.source_receipts_sha256,
    b.max_total_requests, b.max_total_bytes, b.max_total_runtime_ms, b.max_total_candidates,
    b.max_total_admissions, b.max_total_operations, b.max_remote_db_calls, b.max_remote_db_command_bytes,
    b.max_remote_db_result_bytes, b.max_client_requests_per_minute, b.max_global_requests_per_minute,
    b.max_concurrent_pilots, b.max_concurrent_operations, b.max_concurrent_requests_per_host,
    b.max_host_requests_per_second, b.max_storage_bytes, b.max_retained_candidates, b.max_retained_admissions, b.max_retained_denials,
    b.max_retained_operations, b.max_retained_cycles, b.max_retained_signals, b.max_retained_size_evidence, updatedAt];
}

export async function initializePilotBudget(
  driver: D1Driver,
  envelope: DiscoveryPilotEnvelope,
  activationSha256: string,
  updatedAt: string,
): Promise<PilotBudgetRow> {
  const reserve = PILOT_D1_EMERGENCY_RESERVE;
  if (envelope.budgets.max_remote_db_calls < reserve.calls ||
      envelope.budgets.max_remote_db_command_bytes < reserve.commandBytes ||
      envelope.budgets.max_remote_db_result_bytes < reserve.resultBytes) {
    throw new Error("activation_emergency_stop_reserve_unavailable");
  }
  const values = pilotBudgetValues(envelope, activationSha256, updatedAt);
  const columns = `activation_sha256,envelope_sha256,policy_sha256,source_receipts_sha256,
    max_total_requests,max_total_bytes,max_total_runtime_ms,max_total_candidates,max_total_admissions,
    max_total_operations,max_remote_db_calls,max_remote_db_command_bytes,max_remote_db_result_bytes,
    max_client_requests_per_minute,max_global_requests_per_minute,max_concurrent_pilots,
    max_concurrent_operations,max_concurrent_requests_per_host,max_host_requests_per_second,max_storage_bytes,
    max_retained_candidates,max_retained_admissions,max_retained_denials,max_retained_operations,
    max_retained_cycles,max_retained_signals,max_retained_size_evidence,updated_at`;
  const existing = (await driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1"))[0];
  if (existing && existing.activation_sha256 !== activationSha256) {
    const [pilot] = await driver.query<{ owner: string | null; lease_until: string | null }>(
      "SELECT owner, lease_until FROM discovery_pilot_lock WHERE id=1",
    );
    if ((Number(existing.window_active) === 1 && existing.window_deadline_at && Date.parse(existing.window_deadline_at) > Date.parse(updatedAt)) ||
        (pilot?.owner && pilot.lease_until && Date.parse(pilot.lease_until) > Date.parse(updatedAt))) {
      throw new Error("activation_window_already_active");
    }
  }
  if (existing?.activation_sha256 === activationSha256) {
    const expected = Object.fromEntries(columns.split(",").map((column, index) => [column.trim(), values[index]]));
    const immutableColumns = columns.split(",").map((column) => column.trim()).filter((column) => column !== "updated_at");
    if (immutableColumns.some((column) => existing[column as keyof PilotBudgetRow] !== expected[column])) {
      throw new Error("activation_window_budget_hash_conflict");
    }
    if (Number(existing.emergency_reserve_booked) !== 1) throw new Error("activation_emergency_reserve_not_booked");
    return existing;
  }
  // Escrow is INSIDE the approved aggregate, including every enforcing write.
  // Issuance tickets cap even rejected ledger attempts; never refund the escrow.
  await driver.run(`INSERT INTO discovery_pilot_budget
    (id,${columns},used_remote_db_calls,used_remote_db_command_bytes,used_remote_db_result_bytes,emergency_reserve_booked)
    VALUES (1,${columns.split(",").map(() => "?").join(",")},48,64000,64000,1)
    ON CONFLICT(id) DO UPDATE SET ${columns.split(",").filter((column) => column.trim() !== "id").map((column) => `${column.trim()}=excluded.${column.trim()}`).join(",")},
      used_requests=0,used_bytes=0,used_runtime_ms=0,used_candidates=0,used_admissions=0,used_operations=0,
      used_remote_db_calls=48,used_remote_db_command_bytes=64000,used_remote_db_result_bytes=64000,
      ordinary_result_exhausted=0,emergency_reserve_booked=1,emergency_used_statements=0,emergency_used_calls=0,
      emergency_used_command_bytes=0,emergency_used_result_bytes=0,emergency_used_runtime_ms=0,
      reserved_requests=0,reserved_bytes=0,reserved_runtime_ms=0,
      reserved_candidates=0,reserved_admissions=0,reserved_operations=0,current_ordinal=0,operation_state=0,
      operation_requests=0,operation_bytes=0,operation_runtime_ms=0,operation_candidates=0,operation_admissions=0,
      operation_count=0,logical_storage_bytes=0,window_active=0,window_deadline_at=NULL`, values);
  const row = (await driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1"))[0];
  if (!row) throw new Error("activation_window_budget_unavailable");
  return row;
}

async function reservePilotOrdinal(
  driver: D1Driver,
  envelope: DiscoveryPilotEnvelope,
  activationSha256: string,
  ordinal: number,
  maximumAdmissions: number,
  at: string,
): Promise<{ row: PilotBudgetRow; settled: boolean }> {
  let row = (await driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1 AND activation_sha256=?", [activationSha256]))[0];
  if (!row) throw new Error("activation_window_budget_unavailable");
  if (Number(row.current_ordinal) === ordinal) {
    const reserved = Number(row.reserved_requests) + Number(row.reserved_bytes) + Number(row.reserved_runtime_ms) +
      Number(row.reserved_candidates) + Number(row.reserved_admissions) + Number(row.reserved_operations);
    return { row, settled: reserved === 0 };
  }
  if (Number(row.current_ordinal) !== ordinal - 1 ||
      Number(row.reserved_requests) + Number(row.reserved_bytes) + Number(row.reserved_runtime_ms) +
        Number(row.reserved_candidates) + Number(row.reserved_admissions) + Number(row.reserved_operations) !== 0) {
    throw new Error("activation_window_checkpoint_conflict");
  }
  const b = envelope.budgets;
  const ordinaryRuntimeLimit = b.max_total_runtime_ms - PILOT_D1_EMERGENCY_RESERVE.runtimeMs;
  const runtimeReservation = Math.min(b.max_runtime_ms,
    ordinaryRuntimeLimit - Number(row.used_runtime_ms) - Number(row.reserved_runtime_ms));
  if (Number(row.used_requests) + b.max_requests_per_cycle > b.max_total_requests ||
      Number(row.used_bytes) + b.max_bytes_per_cycle > b.max_total_bytes || runtimeReservation < 1_000 ||
      Number(row.used_candidates) + b.max_candidates_per_cycle > b.max_total_candidates ||
      Number(row.used_admissions) + maximumAdmissions > b.max_total_admissions ||
      Number(row.used_operations) + b.max_operations_per_tick > b.max_total_operations) {
    throw new Error("activation_window_total_budget_exhausted");
  }
  const reserved = await driver.run(`UPDATE discovery_pilot_budget SET current_ordinal=?, operation_state=0,
    operation_requests=0,operation_bytes=0,operation_runtime_ms=0,operation_candidates=0,
    operation_admissions=0,operation_count=0,reserved_requests=?,reserved_bytes=?,reserved_runtime_ms=?,
    reserved_candidates=?,reserved_admissions=?,reserved_operations=?,updated_at=?
    WHERE id=1 AND activation_sha256=? AND current_ordinal=? AND used_requests+reserved_requests+?<=max_total_requests
      AND used_bytes+reserved_bytes+?<=max_total_bytes
      AND used_runtime_ms+reserved_runtime_ms+?<=?
      AND used_candidates+reserved_candidates+?<=max_total_candidates
      AND used_admissions+reserved_admissions+?<=max_total_admissions
      AND used_operations+reserved_operations+?<=max_total_operations`,
    [ordinal,b.max_requests_per_cycle,b.max_bytes_per_cycle,runtimeReservation,b.max_candidates_per_cycle,
      maximumAdmissions,b.max_operations_per_tick,at,activationSha256,ordinal-1,b.max_requests_per_cycle,
      b.max_bytes_per_cycle,runtimeReservation,ordinaryRuntimeLimit,b.max_candidates_per_cycle,maximumAdmissions,
      b.max_operations_per_tick]);
  if (reserved.changes !== 1) throw new Error("activation_window_total_budget_exhausted");
  row = (await driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1 AND activation_sha256=?", [activationSha256]))[0];
  if (!row) throw new Error("activation_window_budget_unavailable");
  return { row, settled: false };
}

async function recordPilotOperation(
  driver: D1Driver,
  activationSha256: string,
  ordinal: number,
  state: 1 | 2,
  values: { requests: number; bytes: number; runtimeMs: number; candidates: number; admissions: number; operations: number },
  at: string,
): Promise<void> {
  const result = await driver.run(`UPDATE discovery_pilot_budget SET operation_state=?,operation_requests=?,
    operation_bytes=?,operation_runtime_ms=?,operation_candidates=?,operation_admissions=?,operation_count=?,updated_at=?
    WHERE id=1 AND activation_sha256=? AND current_ordinal=? AND operation_state IN (0,1)`,
    [state,values.requests,values.bytes,values.runtimeMs,values.candidates,values.admissions,values.operations,
      at,activationSha256,ordinal]);
  if (result.changes !== 1) throw new Error("activation_operation_budget_checkpoint_conflict");
}

async function settlePilotOrdinal(
  driver: D1Driver,
  envelope: DiscoveryPilotEnvelope,
  activationSha256: string,
  ordinal: number,
  totals: { requests: number; bytes: number; runtimeMs: number; candidates: number; admissions: number; operations: number },
  storageBytes: number,
  at: string,
): Promise<PilotBudgetRow> {
  const b = envelope.budgets;
  const result = await driver.run(`UPDATE discovery_pilot_budget SET
    used_requests=used_requests+?,used_bytes=used_bytes+?,used_runtime_ms=used_runtime_ms+?,
    used_candidates=used_candidates+?,used_admissions=used_admissions+?,used_operations=used_operations+?,
    reserved_requests=0,reserved_bytes=0,reserved_runtime_ms=0,reserved_candidates=0,
    reserved_admissions=0,reserved_operations=0,logical_storage_bytes=?,updated_at=?
    WHERE id=1 AND activation_sha256=? AND current_ordinal=? AND operation_state=2
      AND ?<=reserved_requests AND ?<=reserved_bytes AND ?<=reserved_runtime_ms
      AND ?<=reserved_candidates AND ?<=reserved_admissions AND ?<=reserved_operations
      AND used_requests+?<=max_total_requests AND used_bytes+?<=max_total_bytes
      AND used_runtime_ms+?<=max_total_runtime_ms-? AND used_candidates+?<=max_total_candidates
      AND used_admissions+?<=max_total_admissions AND used_operations+?<=max_total_operations
      AND used_remote_db_calls<=max_remote_db_calls AND used_remote_db_command_bytes<=max_remote_db_command_bytes
      AND used_remote_db_result_bytes<=max_remote_db_result_bytes AND ?<=max_storage_bytes`,
    [totals.requests,totals.bytes,totals.runtimeMs,totals.candidates,totals.admissions,totals.operations,
      storageBytes,at,activationSha256,ordinal,totals.requests,totals.bytes,totals.runtimeMs,totals.candidates,
      totals.admissions,totals.operations,totals.requests,totals.bytes,totals.runtimeMs,
      PILOT_D1_EMERGENCY_RESERVE.runtimeMs,totals.candidates,totals.admissions,totals.operations,storageBytes]);
  if (result.changes !== 1) throw new Error("activation_window_total_budget_exhausted");
  const row = (await driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1", []))[0];
  if (!row) throw new Error("activation_window_budget_unavailable");
  return row;
}

export async function setPilotWindowActive(
  driver: D1Driver,
  activationSha256: string,
  envelopeSha256: string,
  policySha256: string,
  active: boolean,
  deadlineAt: string | null,
  updatedAt: string,
): Promise<void> {
  const result = await driver.run(`UPDATE discovery_pilot_budget SET window_active=?,
    window_deadline_at=?,updated_at=? WHERE id=1 AND activation_sha256=?
      AND envelope_sha256=? AND policy_sha256=?`,
    [active ? 1 : 0,deadlineAt,updatedAt,activationSha256,envelopeSha256,policySha256]);
  if (result.changes !== 1) throw new Error("activation_window_budget_binding_mismatch");
}

type PilotStopSnapshot = {
  control: { automation_enabled: number; admission_enabled: number; admission_policy_sha256: string; stopped: number } | null;
  budget: { activation_sha256: string; envelope_sha256: string; policy_sha256: string;
    window_active: number; window_deadline_at: string | null; used_runtime_ms: number } | null;
  pilotLock: { activation_sha256: string; owner: string | null; deadline_at: string | null } | null;
  schedulerLock: { cycle_key: string | null; owner: string | null } | null;
};

async function readPilotStopSnapshot(driver: D1Driver): Promise<PilotStopSnapshot> {
  const [row] = await driver.query<{ control_json: string | null; budget_json: string | null;
    pilot_lock_json: string | null; scheduler_lock_json: string | null }>(`SELECT
    (SELECT json_object('automation_enabled',automation_enabled,'admission_enabled',admission_enabled,
      'admission_policy_sha256',admission_policy_sha256,'stopped',stopped)
      FROM discovery_control WHERE id=1) AS control_json,
    (SELECT json_object('activation_sha256',activation_sha256,'envelope_sha256',envelope_sha256,
      'policy_sha256',policy_sha256,'window_active',window_active,'window_deadline_at',window_deadline_at,
      'used_runtime_ms',used_runtime_ms)
      FROM discovery_pilot_budget WHERE id=1) AS budget_json,
    (SELECT json_object('activation_sha256',activation_sha256,'owner',owner,'deadline_at',deadline_at)
      FROM discovery_pilot_lock WHERE id=1) AS pilot_lock_json,
    (SELECT json_object('cycle_key',cycle_key,'owner',owner)
      FROM discovery_scheduler_lock WHERE id=1) AS scheduler_lock_json`);
  if (!row) throw new Error("activation_emergency_stop_readback_unavailable");
  const parse = <T>(value: string | null): T | null => {
    if (value === null) return null;
    try { return JSON.parse(value) as T; } catch { throw new Error("activation_emergency_stop_readback_invalid"); }
  };
  return {
    control: parse<PilotStopSnapshot["control"]>(row.control_json),
    budget: parse<PilotStopSnapshot["budget"]>(row.budget_json),
    pilotLock: parse<PilotStopSnapshot["pilotLock"]>(row.pilot_lock_json),
    schedulerLock: parse<PilotStopSnapshot["schedulerLock"]>(row.scheduler_lock_json),
  };
}

async function releaseOwnedPilotLease(driver: D1Driver, activationSha256: string, owner: string): Promise<void> {
  const cleanup = driver instanceof MeteredPilotD1Driver ? driver.emergencyDriver() : driver;
  const released = await cleanup.run(`UPDATE discovery_pilot_lock SET owner=NULL,lease_until=NULL
    WHERE id=1 AND activation_sha256=? AND owner=?`, [activationSha256, owner]);
  const [lock] = await cleanup.query<{ activation_sha256: string; owner: string | null }>(
    "SELECT activation_sha256,owner FROM discovery_pilot_lock WHERE id=1");
  if (!lock || lock.activation_sha256 !== activationSha256 || lock.owner !== null ||
      (released.changes !== 1 && lock.owner === owner)) {
    throw new Error("activation_pilot_lease_release_unverified");
  }
}

/** Close only the active, hash-bound pilot window; never release a lease not owned here. */
export async function finalizePilotWindow(input: {
  driver: D1Driver;
  envelope: DiscoveryPilotEnvelope;
  activationSha256: string;
  at: string;
  stop: boolean;
  expectedPilotOwner?: string;
}): Promise<void> {
  const cleanup = input.driver instanceof MeteredPilotD1Driver ? input.driver.emergencyDriver() : input.driver;
  const before = await readPilotStopSnapshot(cleanup);
  const policySha256 = input.envelope.target.policy_sha256;
  if (!before.control || !before.budget || before.budget.activation_sha256 !== input.activationSha256 ||
      before.budget.envelope_sha256 !== input.activationSha256 || before.budget.policy_sha256 !== policySha256 ||
      before.control.admission_policy_sha256 !== policySha256) {
    throw new Error("activation_emergency_stop_binding_mismatch");
  }
  if (Number(before.budget.window_active) !== 1) {
    if (Number(before.control.automation_enabled) === 0 && Number(before.control.admission_enabled) === 0) return;
    throw new Error("activation_emergency_stop_window_not_owned");
  }
  if (!before.pilotLock || !before.schedulerLock || before.schedulerLock.owner !== null ||
      before.schedulerLock.cycle_key !== null ||
      (before.pilotLock.owner !== null && (before.pilotLock.owner !== input.expectedPilotOwner ||
        before.pilotLock.activation_sha256 !== input.activationSha256 ||
        before.pilotLock.deadline_at !== before.budget.window_deadline_at))) {
    throw new Error("activation_emergency_stop_owner_binding_mismatch");
  }
  if (before.pilotLock.owner === input.expectedPilotOwner && input.expectedPilotOwner) {
    const released = await cleanup.run(`UPDATE discovery_pilot_lock SET owner=NULL,lease_until=NULL
      WHERE id=1 AND activation_sha256=? AND owner=?`, [input.activationSha256,input.expectedPilotOwner]);
    if (released.changes !== 1) throw new Error("activation_pilot_lease_release_unverified");
  }
  const results = await cleanup.batch([
    { sql: `UPDATE discovery_control SET automation_enabled=0,admission_enabled=0,
        stopped=CASE WHEN ?=1 THEN 1 ELSE stopped END,updated_at=?
      WHERE id=1 AND admission_policy_sha256=?
        AND EXISTS (SELECT 1 FROM discovery_pilot_budget WHERE id=1 AND activation_sha256=?
          AND envelope_sha256=? AND policy_sha256=? AND window_active=1)
        AND (SELECT owner FROM discovery_pilot_lock WHERE id=1) IS NULL
        AND (SELECT owner FROM discovery_scheduler_lock WHERE id=1) IS NULL
        AND (SELECT cycle_key FROM discovery_scheduler_lock WHERE id=1) IS NULL`,
      params: [input.stop ? 1 : 0,input.at,policySha256,input.activationSha256,input.activationSha256,policySha256] },
    { sql: `UPDATE discovery_pilot_budget SET window_active=0,window_deadline_at=NULL,updated_at=?
      WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=? AND window_active=1
        AND (SELECT owner FROM discovery_pilot_lock WHERE id=1) IS NULL
        AND (SELECT owner FROM discovery_scheduler_lock WHERE id=1) IS NULL
        AND (SELECT cycle_key FROM discovery_scheduler_lock WHERE id=1) IS NULL`,
      params: [input.at,input.activationSha256,input.activationSha256,policySha256] },
  ]);
  if (results.length !== 2 || results.some((result) => result.changes !== 1)) {
    throw new Error("activation_emergency_stop_write_failed");
  }
  const after = await readPilotStopSnapshot(cleanup);
  if (!after.control || !after.budget || !after.pilotLock || !after.schedulerLock ||
      after.pilotLock.owner !== null || after.schedulerLock.owner !== null || after.schedulerLock.cycle_key !== null ||
      after.budget.activation_sha256 !== input.activationSha256 ||
      after.budget.envelope_sha256 !== input.activationSha256 || after.budget.policy_sha256 !== policySha256 ||
      after.control.admission_policy_sha256 !== policySha256 || Number(after.budget.window_active) !== 0 ||
      after.budget.window_deadline_at !== null || Number(after.control.automation_enabled) !== 0 ||
      Number(after.control.admission_enabled) !== 0 ||
      Number(after.control.stopped) !== (input.stop ? 1 : Number(before.control.stopped))) {
    throw new Error("activation_emergency_stop_readback_mismatch");
  }
}

/** Supported operator stop: disable the bound window, but never steal any worker's lease. */
export async function stopPilotWindowIndependently(input: {
  driver: D1Driver;
  envelope: DiscoveryPilotEnvelope;
  activationSha256: string;
  at: string;
}): Promise<void> {
  const driver = input.driver;
  const policy = input.envelope.target.policy_sha256;
  const before = await readPilotStopSnapshot(driver);
  if (!before.control || !before.budget || before.budget.activation_sha256 !== input.activationSha256 ||
      before.budget.envelope_sha256 !== input.activationSha256 || before.budget.policy_sha256 !== policy ||
      before.control.admission_policy_sha256 !== policy) throw new Error("activation_emergency_stop_binding_mismatch");
  const results = await driver.batch([
    { sql: `UPDATE discovery_control SET automation_enabled=0,admission_enabled=0,stopped=1,updated_at=?
      WHERE id=1 AND admission_policy_sha256=?
        AND EXISTS (SELECT 1 FROM discovery_pilot_budget WHERE id=1
          AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=? AND emergency_reserve_booked=1)`,
      params: [input.at,policy,input.activationSha256,input.activationSha256,policy] },
    { sql: `UPDATE discovery_pilot_budget SET window_active=0,window_deadline_at=NULL,updated_at=?
      WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=?
        AND EXISTS (SELECT 1 FROM discovery_control WHERE id=1 AND admission_policy_sha256=?
          AND automation_enabled=0 AND admission_enabled=0 AND stopped=1)`,
      params: [input.at,input.activationSha256,input.activationSha256,policy,policy] },
  ]);
  if (results.length !== 2 || results.some((result) => result.changes !== 1)) throw new Error("activation_emergency_stop_write_failed");
  const after = await readPilotStopSnapshot(driver);
  if (!after.control || !after.budget || after.budget.activation_sha256 !== input.activationSha256 ||
      after.budget.envelope_sha256 !== input.activationSha256 || after.budget.policy_sha256 !== policy ||
      after.control.admission_policy_sha256 !== policy || Number(after.budget.window_active) !== 0 ||
      after.budget.window_deadline_at !== null || Number(after.control.automation_enabled) !== 0 ||
      Number(after.control.admission_enabled) !== 0 || Number(after.control.stopped) !== 1) {
    throw new Error("activation_emergency_stop_readback_mismatch");
  }
}

export async function runCadencedDiscoveryPilot(input: {
  driver: D1Driver;
  envelope: DiscoveryPilotEnvelope;
  activationSha256: string;
  owner?: string;
  sourceReceipts?: readonly SourceReceipt[];
  manifestPath?: string;
  manifestEntries?: readonly ManifestBoard[];
  fixtures?: boolean;
  transport?: DiscoveryTransport;
  collectors?: Record<string, SourceCollector>;
  verifyCandidate?: CandidateBoardVerifier;
  verificationTransport?: NonNullable<Parameters<CandidateBoardVerifier>[5]>;
  verificationHostPacer?: NonNullable<Parameters<CandidateBoardVerifier>[6]>;
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<DiscoveryPilotResult> {
  if (!/^[a-f0-9]{64}$/i.test(input.activationSha256)) throw new Error("activation_envelope_sha256_invalid");
  const clock = input.now ?? (() => new Date());
  const sleep = input.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const envelope = parseDiscoveryPilotEnvelope(input.envelope);
  assertPilotCollectionTime(envelope, clock());
  const cleanupDriver = input.driver instanceof MeteredPilotD1Driver ? input.driver.leaseCleanupDriver() : input.driver;
  const sourceReceipts = input.sourceReceipts ?? mergePilotSourceReceipts(
    loadSourceReceipts("manifest/sources.json"), envelope.supplemental_source_receipts,
  );
  if (await sourceReceiptSetSha256(sourceReceipts) !== envelope.target.source_receipts_sha256 ||
      new Set(sourceReceipts.map((receipt) => receipt.source_id)).size !== sourceReceipts.length) {
    throw new Error("activation_source_receipt_set_hash_mismatch");
  }
  const sourceReceiptsById = new Map(sourceReceipts.map((receipt) => [receipt.source_id, receipt]));
  if (!envelope.admission_policy.permitted_sources.length ||
      envelope.admission_policy.permitted_sources.some((sourceId) => {
        const receipt = sourceReceiptsById.get(sourceId);
        return !receipt || !collectionGate(receipt).collect || receipt.access_mode !== "public_page" ||
          !receipt.reviewed_by?.trim() || !receipt.reviewed_at || !timestamp(receipt.reviewed_at) ||
          Date.parse(receipt.reviewed_at) > Date.parse(envelope.approval.approved_at);
      })) {
    throw new Error("activation_policy_source_receipt_unavailable");
  }
  await assertPilotSourceReceiptsSynced(input.driver, sourceReceipts, envelope.target.source_receipts_sha256);
  await assertPilotActivationControl(input.driver, envelope);
  const [policyGrant] = await input.driver.query<{ policy_json: string; policy_version: string }>(
    "SELECT policy_json, policy_version FROM discovery_policy_grants WHERE policy_sha256=? AND revoked_at IS NULL",
    [envelope.target.policy_sha256],
  );
  let policy: DiscoveryAdmissionPolicy | null = null;
  try { if (policyGrant) policy = validateAdmissionPolicy(JSON.parse(policyGrant.policy_json)); } catch { /* fail closed below */ }
  if (!policy || policyGrant?.policy_version !== policy.version ||
      canonicalJson(policy) !== canonicalJson(envelope.admission_policy) ||
      await sha256(canonicalJson(policy)) !== envelope.target.policy_sha256) {
    throw new Error("activation_policy_hash_mismatch");
  }
  const maximumAdmissions = policy.max_admissions_per_cycle;
  if (!Number.isSafeInteger(maximumAdmissions) || maximumAdmissions < 1 ||
      envelope.budgets.max_total_admissions < maximumAdmissions) {
    throw new Error("activation_admission_budget_invalid");
  }
  const candidateStart = clock().getTime();
  if (Date.parse(envelope.approval.approved_at) > candidateStart) throw new Error("activation_not_yet_approved");
  const initialBudget = await initializePilotBudget(input.driver, envelope, input.activationSha256, iso(clock));
  let startedMs = candidateStart;
  let startedAt = new Date(candidateStart).toISOString();
  let deadlineMs = pilotCollectionDeadlineMs(envelope, candidateStart);
  let deadlineAt = new Date(deadlineMs).toISOString();
  const prefix = `pilot.${input.activationSha256.slice(0, 12)}`;
  const owner = input.owner ?? randomUUID();
  const cycles: ScheduledCycleResult[] = [];
  const operations: DiscoveryPilotResult["operations"] = [];
  let totalRequests = 0;
  let totalBytes = 0;
  let totalRuntimeMs = 0;
  let totalCandidates = 0;
  let totalAdmissions = 0;
  let logicalStorageBytes = 0;
  let budget: PilotBudgetRow | null = initialBudget;
  let state: DiscoveryPilotResult["state"] = "completed";
  let error: string | null = null;
  const leaseUntil = (at: Date): string => new Date(Math.min(deadlineMs, at.getTime() + PILOT_LEASE_MS)).toISOString();
  const claim = await input.driver.query<{ owner: string; started_at: string; deadline_at: string; next_ordinal: number }>(
    `UPDATE discovery_pilot_lock SET activation_sha256=?, owner=?, lease_until=?,
       started_at=CASE WHEN activation_sha256=? THEN COALESCE(started_at, ?) ELSE ? END,
       deadline_at=CASE WHEN activation_sha256=? THEN ${envelope.format === "gji.discovery.pilot.v4"
         ? "MIN(COALESCE(deadline_at, ?), ?)" : "COALESCE(deadline_at, ?)"} ELSE ? END,
       next_ordinal=CASE WHEN activation_sha256=? THEN next_ordinal ELSE 1 END
     WHERE id=1 AND (owner IS NULL OR lease_until IS NULL OR lease_until<=?)
     RETURNING owner, started_at, deadline_at, next_ordinal`,
    [input.activationSha256, owner, leaseUntil(clock()), input.activationSha256, startedAt, startedAt,
      input.activationSha256, deadlineAt, ...(envelope.format === "gji.discovery.pilot.v4" ? [deadlineAt] : []),
      deadlineAt, input.activationSha256, iso(clock)],
  );
  if (!claim[0]) throw new Error("activation_pilot_already_running");
  startedAt = String(claim[0].started_at);
  startedMs = Date.parse(startedAt);
  deadlineAt = String(claim[0].deadline_at);
  deadlineMs = Date.parse(deadlineAt);
  if (envelope.format === "gji.discovery.pilot.v4") {
    // Even a persisted restart checkpoint cannot extend the hash-bound absolute cutoff.
    deadlineMs = Math.min(deadlineMs, pilotCollectionDeadlineMs(envelope, startedMs));
    deadlineAt = new Date(deadlineMs).toISOString();
  }
  const firstOrdinal = Number(claim[0].next_ordinal);
  const renew = async () => {
    const now = clock();
    if (now.getTime() >= deadlineMs) return false;
    const renewed = await input.driver.query<{ owner: string }>(
      `UPDATE discovery_pilot_lock SET lease_until=?
       WHERE id=1 AND activation_sha256=? AND owner=? AND lease_until>? RETURNING owner`,
      [leaseUntil(now), input.activationSha256, owner, now.toISOString()],
    );
    return renewed.length === 1;
  };
  let policySha256 = "";
  const ensureActive = async () => {
    if (clock().getTime() >= deadlineMs) return false;
    if (!await renew()) throw new Error("activation_pilot_lease_lost");
    const control = await pilotControl(input.driver);
    if (control.admission_policy_sha256 !== envelope.target.policy_sha256 ||
        (policySha256 && control.admission_policy_sha256 !== policySha256)) throw new Error("activation_policy_changed");
    policySha256 ||= control.admission_policy_sha256;
    if (envelope.budgets.max_requests_per_cycle > control.max_requests ||
        envelope.budgets.max_bytes_per_cycle > control.max_bytes ||
        envelope.budgets.max_runtime_ms > control.max_runtime_ms ||
        envelope.budgets.max_candidates_per_cycle > control.max_candidates) {
      throw new Error("activation_budget_exceeds_durable_control");
    }
    return true;
  };
  try {
    if (!Number.isFinite(startedMs) || !Number.isFinite(deadlineMs) || firstOrdinal < 1) {
      throw new Error("activation_pilot_checkpoint_invalid");
    }
    if (!await ensureActive()) state = "expired";
    await setPilotWindowActive(input.driver, input.activationSha256, input.activationSha256,
      envelope.target.policy_sha256, true, deadlineAt, iso(clock));
    totalRequests = Number(budget.used_requests);
    totalBytes = Number(budget.used_bytes);
    totalRuntimeMs = Number(budget.used_runtime_ms);
    totalCandidates = Number(budget.used_candidates);
    totalAdmissions = Number(budget.used_admissions);
    logicalStorageBytes = Number(budget.logical_storage_bytes);
    const manifestPath = input.manifestPath ?? "manifest/boards.json";
    const manifestEntries = (input.manifestEntries ?? loadManifest(manifestPath)).map((entry) => ({
      ...entry,
      rate_limit: {
        ...entry.rate_limit,
        max_rps: Math.min(entry.rate_limit?.max_rps ?? envelope.budgets.max_host_requests_per_second,
          envelope.budgets.max_host_requests_per_second),
      },
    }));
    const cycleStepLimit = Math.min(sourceReceipts.length + 2, 128);
    for (let ordinal = firstOrdinal; state === "completed" && ordinal <= envelope.window.max_cycles; ordinal += 1) {
      const targetMs = startedMs + (ordinal - 1) * envelope.window.interval_seconds * 1_000;
      while (clock().getTime() < targetMs && clock().getTime() < deadlineMs) {
        if (!await ensureActive()) { state = "expired"; break; }
        await sleep(Math.min(30_000, targetMs - clock().getTime(), deadlineMs - clock().getTime()));
      }
      if (state !== "completed") break;
      if (clock().getTime() >= deadlineMs) { state = "expired"; break; }
      if (!await ensureActive()) { state = "expired"; break; }
      const cycleKey = `${prefix}.${String(ordinal).padStart(4, "0")}`;
      const currentBudget = (await input.driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1", []))[0];
      if (!currentBudget) throw new Error("activation_window_budget_unavailable");
      if (Number(currentBudget.current_ordinal) < ordinal) {
        await ensurePilotStorageHeadroom(input.driver, envelope, maximumAdmissions);
      }
      const reservation = await reservePilotOrdinal(input.driver, envelope, input.activationSha256,
        ordinal, maximumAdmissions, iso(clock));
      budget = reservation.row;
      const operationCaps = {
        requests: Math.min(MAX_OPERATION_REQUESTS, Math.floor(envelope.budgets.max_requests_per_cycle / 2)),
        bytes: Math.min(MAX_OPERATION_BYTES, Math.floor(envelope.budgets.max_bytes_per_cycle / 2)),
        runtimeMs: Math.max(1_000, Math.min(MAX_OPERATION_RUNTIME_MS,
          Math.floor(Number(budget.reserved_runtime_ms) / 2))),
        candidates: Math.min(MAX_OPERATION_CANDIDATES, Math.floor(envelope.budgets.max_candidates_per_cycle / 2)),
      };
      let operationUsage = {
        requests: Number(budget.operation_requests), bytes: Number(budget.operation_bytes),
        runtimeMs: Number(budget.operation_runtime_ms), candidates: Number(budget.operation_candidates),
        admissions: Number(budget.operation_admissions), operations: Number(budget.operation_count),
      };
      if (!reservation.settled && Number(budget.operation_state) === 1) {
        operationUsage = {
          requests: operationCaps.requests, bytes: operationCaps.bytes, runtimeMs: operationCaps.runtimeMs,
          candidates: operationCaps.candidates, admissions: maximumAdmissions,
          operations: 1,
        };
        await recordPilotOperation(input.driver, input.activationSha256, ordinal, 2, operationUsage, iso(clock));
        budget = (await input.driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1", []))[0]!;
      } else if (!reservation.settled && Number(budget.operation_state) === 0) {
        await recordPilotOperation(input.driver, input.activationSha256, ordinal, 1,
          { requests: 0, bytes: 0, runtimeMs: 0, candidates: 0, admissions: 0, operations: 0 }, iso(clock));
        if (envelope.budgets.max_operations_per_tick) {
          const operation = await runOneDiscoveryOperation(input.driver, {
            now: () => iso(clock),
            deadlineAt,
            maxRequests: operationCaps.requests,
            maxBytes: operationCaps.bytes,
            maxRuntimeMs: operationCaps.runtimeMs,
            maxCandidates: operationCaps.candidates,
            maxHostRequestsPerSecond: envelope.budgets.max_host_requests_per_second,
            sourceReceipts,
            pilotExecution: {
              activationSha256: input.activationSha256, owner, deadlineAt,
              policySha256: envelope.target.policy_sha256,
              sourceReceiptsSha256: envelope.target.source_receipts_sha256,
            },
          });
          if (operation) {
            operationUsage = {
              requests: operation.request_count,
              bytes: operation.bytes_count,
              runtimeMs: operation.runtime_ms,
              candidates: Math.min(operationCaps.candidates, Number(operation.results.board_candidates_recorded ?? 0)),
              admissions: Math.min(maximumAdmissions, Number(operation.results.net_new_admissions ?? 0)),
              operations: 1,
            };
            operations.push({ operation_id: operation.operation_id, state: operation.state,
              requests: operation.request_count, bytes: operation.bytes_count });
          } else {
            operationUsage = { requests: 0, bytes: 0, runtimeMs: 0, candidates: 0, admissions: 0, operations: 0 };
          }
        }
        await recordPilotOperation(input.driver, input.activationSha256, ordinal, 2, operationUsage, iso(clock));
        budget = (await input.driver.query<PilotBudgetRow>("SELECT * FROM discovery_pilot_budget WHERE id=1", []))[0]!;
      }
      if (!await ensureActive()) { state = "stopped"; break; }
      const cycleRequestBudget = envelope.budgets.max_requests_per_cycle - operationUsage.requests;
      const cycleByteBudget = envelope.budgets.max_bytes_per_cycle - operationUsage.bytes;
      const cycleRuntimeBudget = Number(budget.reserved_runtime_ms) - operationUsage.runtimeMs;
      const cycleCandidateBudget = envelope.budgets.max_candidates_per_cycle - operationUsage.candidates;
      if (cycleRequestBudget < 1 || cycleByteBudget < 1 || cycleRuntimeBudget < 1_000 || cycleCandidateBudget < 1) {
        throw new Error("activation_shared_cycle_budget_exhausted");
      }
      let result: ScheduledCycleResult | null = null;
      for (let step = 0; step < cycleStepLimit; step += 1) {
        if (!await ensureActive()) { state = "stopped"; break; }
        result = await runScheduledLocalCycle({
          driver: input.driver,
          cleanupDriver,
          cycleKey,
          sourceReceipts,
          manifestPath,
          fixtures: input.fixtures ?? false,
          transport: input.transport,
          collectors: input.collectors,
          verifyCandidate: input.verifyCandidate,
          verificationTransport: input.verificationTransport,
          verificationHostPacer: input.verificationHostPacer,
          now: () => iso(clock),
          ...(manifestEntries ? { manifestEntries } : {}),
          maxRequests: cycleRequestBudget,
          maxBytes: cycleByteBudget,
          maxRuntimeMs: cycleRuntimeBudget,
          maxCandidates: cycleCandidateBudget,
          maxHostRequestsPerSecond: envelope.budgets.max_host_requests_per_second,
          activationDeadline: deadlineAt,
          pilotExecution: {
            activationSha256: input.activationSha256, owner, deadlineAt,
            policySha256: envelope.target.policy_sha256,
            sourceReceiptsSha256: envelope.target.source_receipts_sha256,
          },
        });
        if (result.state !== "running") break;
      }
      if (!result) throw new Error("activation_cycle_did_not_start");
      if (result.state === "running") throw new Error("activation_cycle_step_limit_exhausted");
      const cycleRequests = Number(result.metrics.requests ?? 0);
      const cycleBytes = Number(result.metrics.bytes ?? 0);
      const cycleRuntime = Number(result.metrics.runtime_ms ?? 0);
      const cycleCandidates = Number(result.metrics.candidates ?? 0);
      const cycleAdmissions = Number(result.metrics.net_new_admissions ?? 0);
      if (!reservation.settled) {
        const storage = await pilotStorageSnapshot(input.driver);
        budget = await settlePilotOrdinal(input.driver, envelope, input.activationSha256, ordinal, {
          requests: operationUsage.requests + cycleRequests,
          bytes: operationUsage.bytes + cycleBytes,
          runtimeMs: operationUsage.runtimeMs + cycleRuntime,
          candidates: operationUsage.candidates + cycleCandidates,
          admissions: operationUsage.admissions + cycleAdmissions,
          operations: operationUsage.operations,
        }, storage.bytes, iso(clock));
      }
      cycles.push(result);
      totalRequests = Number(budget.used_requests);
      totalBytes = Number(budget.used_bytes);
      totalRuntimeMs = Number(budget.used_runtime_ms);
      totalCandidates = Number(budget.used_candidates);
      totalAdmissions = Number(budget.used_admissions);
      logicalStorageBytes = Number(budget.logical_storage_bytes);
      if (result.state === "stopped") { state = "stopped"; break; }
      if (result.state === "refused" || result.state === "failed") {
        state = "failed";
        error = result.error;
        break;
      }
      const advanced = await input.driver.run(
        "UPDATE discovery_pilot_lock SET next_ordinal=? WHERE id=1 AND activation_sha256=? AND owner=?",
        [ordinal + 1, input.activationSha256, owner],
      );
      if (advanced.changes !== 1) throw new Error("activation_pilot_lease_lost");
      if (clock().getTime() >= deadlineMs && ordinal < envelope.window.max_cycles) {
        state = "expired";
        break;
      }
    }
    if (firstOrdinal > envelope.window.max_cycles) state = "completed";
    if (clock().getTime() >= deadlineMs && state === "completed" && firstOrdinal <= envelope.window.max_cycles) state = "expired";
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    state = clock().getTime() >= deadlineMs ? "expired" : /stopped|disabled|inactive|not_enabled/.test(message) ? "stopped" : "failed";
    error = message.slice(0, 500);
  } finally {
    await releaseOwnedPilotLease(input.driver, input.activationSha256, owner);
  }
  const finalBudget = (await input.driver.query<PilotBudgetRow>(
    "SELECT * FROM discovery_pilot_budget WHERE id=1 AND activation_sha256=?", [input.activationSha256],
  ))[0];
  if (finalBudget) {
    totalRequests = Number(finalBudget.used_requests);
    totalBytes = Number(finalBudget.used_bytes);
    totalRuntimeMs = Number(finalBudget.used_runtime_ms);
    totalCandidates = Number(finalBudget.used_candidates);
    totalAdmissions = Number(finalBudget.used_admissions);
    logicalStorageBytes = Number(finalBudget.logical_storage_bytes);
  }
  const issuance = input.driver instanceof MeteredPilotD1Driver ? input.driver.sharedAccountingSnapshot() : null;
  return {
    state,
    activation_sha256: input.activationSha256,
    started_at: startedAt,
    deadline_at: deadlineAt,
    cycles,
    operations,
    total_requests: totalRequests,
    total_bytes: totalBytes,
    total_runtime_ms: totalRuntimeMs,
    total_candidates: totalCandidates,
    total_admissions: totalAdmissions,
    reserved_requests: Number(finalBudget?.reserved_requests ?? 0),
    reserved_bytes: Number(finalBudget?.reserved_bytes ?? 0),
    reserved_runtime_ms: Number(finalBudget?.reserved_runtime_ms ?? 0),
    logical_storage_bytes: logicalStorageBytes,
    remote_db_calls: issuance?.calls ?? Number(finalBudget?.used_remote_db_calls ?? 0),
    remote_db_command_bytes: issuance?.commandBytes ?? Number(finalBudget?.used_remote_db_command_bytes ?? 0),
    remote_db_result_bytes: issuance?.resultBytes ?? Number(finalBudget?.used_remote_db_result_bytes ?? 0),
    billing_cost_usd: null,
    billing_cost_status: "unknown",
    error,
  };
}

export async function loadPilotInputs(paths: { sourcesPath?: string; manifestPath?: string } = {}): Promise<{
  sourceReceipts: SourceReceipt[];
  manifestEntries: ManifestBoard[];
}> {
  return {
    sourceReceipts: loadSourceReceipts(paths.sourcesPath ?? "manifest/sources.json"),
    manifestEntries: loadManifest(paths.manifestPath ?? "manifest/boards.json"),
  };
}
