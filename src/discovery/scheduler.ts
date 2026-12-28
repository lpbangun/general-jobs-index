// One durable scheduled step at a time. The scheduled-cycle ledger checkpoints
// source progress before proceeding to the existing whole-board ingest core.
import type { D1Driver } from "../db/d1-driver";
import { runIngestCycle, type IngestRunSummary } from "../ingest/run";
import { loadManifest, type ManifestBoard } from "../ingest/manifest";
import { canonicalEndpoint } from "../lib/ats-adapters";
import { CANONICAL_VERIFIER_USER_AGENT } from "../lib/uas";
import { paceReviewedHost } from "./host-pacing";
import { persistSignals } from "./signals-store";
import { resolveBoardFromLinks } from "./boards";
import { collectionGate } from "./sources";
import { launchRegistryContains, loadLaunchRegistryIndex, type LaunchRegistryIndex } from "./launch-registry";
import { normalizeDomain } from "./leads";
import { runDiscoveryCycle } from "./pipeline";
import {
  claimNextDiscoveryOperation,
  completeDiscoveryOperation,
  canonicalJson,
  sha256,
  loadReviewedSourceReceipts,
  renewDiscoveryOperationLease,
  recordDiscoveryCandidate,
  persistReviewedSourceReceipts,
  type DiscoveryOperation,
} from "./operations";
import { createHttpTransport, type DiscoveryTransport, type SourceCollector } from "./collectors";
import {
  admitVerifiedCandidates,
  validateAdmissionPolicy,
  type CandidateBoardVerifier,
  type DiscoveryAdmissionPolicy,
  type NetworkAllowance,
} from "./admission";
import type { SourceReceipt, WikidataEmployerEvidence } from "./types";
import { parseSourceReceipt } from "./sources";
import { applyAdmittedJobSectors } from "./job-sector";
import { facetValueAllowed, type OpenVocabularyParam } from "../serve/params";
import { readFacetVocabulary, runSearch } from "../serve/search";
import { parseSearchParams } from "../serve/params";

const RUN_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const TERMINAL_CYCLE_STATES = new Set(["completed", "partial", "refused", "failed", "stopped"]);

class ScheduledCycleStopped extends Error {}
class ScheduledCycleBudgetExceeded extends Error {}
class OperationStopRequested extends Error {}
class OperationBudgetExceeded extends Error {}

const PILOT_REFRESH_AUTHORIZATION = Symbol("pilot_refresh_authorization");

export type ScheduledPilotExecution = {
  activationSha256: string;
  owner: string;
  deadlineAt: string;
  policySha256: string;
  sourceReceiptsSha256: string;
};

export type ScheduledCycleResult = {
  cycle_key: string;
  state: "running" | "completed" | "partial" | "refused" | "failed" | "stopped";
  replayed: boolean;
  checkpoint: Record<string, unknown>;
  metrics: Record<string, unknown>;
  error: string | null;
};

export type ScheduledCycleOptions = {
  driver: D1Driver;
  cleanupDriver?: D1Driver;
  cycleKey: string;
  sourceReceipts: readonly SourceReceipt[];
  transport?: DiscoveryTransport;
  now?: () => string;
  /** Reuses the existing approved-only complete-board lifecycle runner under the remaining cycle budget. */
  refreshApprovedBoards: (
    runKey: string,
    allowance: NetworkAllowance,
    ensureActive: (requestDelta?: number, byteDelta?: number) => Promise<void>,
    pilotPolicy?: DiscoveryAdmissionPolicy,
  ) => Promise<unknown>;
  /** Fixture-only verifier; production uses the pinned canonical HTTPS verifier. */
  verifyCandidate?: CandidateBoardVerifier;
  /** Offline-only transport and pacing seams for canonical board verification. */
  verificationTransport?: NonNullable<Parameters<CandidateBoardVerifier>[5]>;
  verificationHostPacer?: NonNullable<Parameters<CandidateBoardVerifier>[6]>;
  /** Fixture-only collector overrides; production uses the built-in receipt-bound collectors. */
  collectors?: Record<string, SourceCollector>;
  /** Fixture-only override; defaults are the durable D1 control row. */
  maxRuntimeMs?: number;
  maxRequests?: number;
  maxBytes?: number;
  maxCandidates?: number;
  maxHostRequestsPerSecond?: number;
  activationDeadline?: string;
  pilotExecution?: ScheduledPilotExecution;
};

function parseJson<T>(value: unknown, fallback: T): T {
  try { return JSON.parse(String(value)) as T; } catch { return fallback; }
}

async function scheduledPolicyForCycle(
  driver: D1Driver,
  sourceReceipts: readonly SourceReceipt[],
  execution?: ScheduledPilotExecution,
): Promise<DiscoveryAdmissionPolicy | null> {
  const [control] = await driver.query<{ admission_policy_sha256: string; admission_enabled: number }>(
    "SELECT admission_policy_sha256, admission_enabled FROM discovery_control WHERE id=1",
  );
  const selectedPolicySha256 = execution?.policySha256 ?? String(control?.admission_policy_sha256 ?? "");
  if (!execution && !selectedPolicySha256) {
    if (Number(control?.admission_enabled ?? 0) === 1) throw new Error("discovery_admission_scope_missing");
    return null;
  }
  if (!/^[a-f0-9]{64}$/.test(selectedPolicySha256) ||
      (execution && !/^[a-f0-9]{64}$/.test(execution.sourceReceiptsSha256))) {
    throw new Error("activation_policy_scope_invalid");
  }
  if (control?.admission_policy_sha256 !== selectedPolicySha256) {
    throw new Error("activation_policy_hash_mismatch");
  }
  const [grant] = await driver.query<{
    policy_version: string; policy_json: string; approved_by: string; approved_at: string; revoked_at: string | null;
  }>(
    "SELECT policy_version, policy_json, approved_by, approved_at, revoked_at FROM discovery_policy_grants WHERE policy_sha256=?",
    [selectedPolicySha256],
  );
  if (!grant || grant.revoked_at || !grant.approved_by.trim() || !Number.isFinite(Date.parse(grant.approved_at))) {
    throw new Error("activation_policy_grant_inactive");
  }
  let policy: DiscoveryAdmissionPolicy;
  try { policy = validateAdmissionPolicy(JSON.parse(grant.policy_json)); }
  catch { throw new Error("activation_policy_scope_invalid"); }
  if (policy.version !== grant.policy_version || await sha256(canonicalJson(policy)) !== selectedPolicySha256) {
    throw new Error("activation_policy_scope_invalid");
  }
  const orderedReceipts = [...sourceReceipts].sort((left, right) => left.source_id.localeCompare(right.source_id));
  if (new Set(orderedReceipts.map((receipt) => receipt.source_id)).size !== sourceReceipts.length ||
      (execution && await sha256(canonicalJson(orderedReceipts)) !== execution.sourceReceiptsSha256)) {
    throw new Error(execution ? "activation_source_receipt_set_hash_mismatch" : "discovery_source_receipt_set_invalid");
  }
  const receiptsById = new Map(orderedReceipts.map((receipt) => [receipt.source_id, receipt]));
  const approvedAt = Date.parse(grant.approved_at);
  if (!policy.permitted_sources.length || policy.permitted_sources.some((sourceId) => {
    const receipt = receiptsById.get(sourceId);
    return !receipt || !collectionGate(receipt).collect || receipt.access_mode !== "public_page" ||
      !receipt.reviewed_by?.trim() || !receipt.reviewed_at || !Number.isFinite(Date.parse(receipt.reviewed_at)) ||
      Date.parse(receipt.reviewed_at) > approvedAt;
  })) {
    throw new Error("activation_policy_source_receipt_unavailable");
  }
  return policy;
}

async function fingerprint(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function finishResult(row: Record<string, unknown>, replayed = false): ScheduledCycleResult {
  return {
    cycle_key: String(row.cycle_key),
    state: row.state as ScheduledCycleResult["state"],
    replayed,
    checkpoint: parseJson(row.checkpoint_json, {}),
    metrics: parseJson(row.metrics_json, {}),
    error: row.error == null ? null : String(row.error),
  };
}

async function readCycle(driver: D1Driver, cycleKey: string): Promise<Record<string, unknown> | null> {
  const [row] = await driver.query<Record<string, unknown>>(
    "SELECT * FROM discovery_cycles WHERE cycle_key=?",
    [cycleKey],
  );
  return row ?? null;
}

async function saveCycle(
  driver: D1Driver,
  cycleKey: string,
  state: ScheduledCycleResult["state"],
  now: string,
  checkpoint: Record<string, unknown>,
  metrics: Record<string, unknown>,
  error: string | null = null,
): Promise<ScheduledCycleResult> {
  const terminal = TERMINAL_CYCLE_STATES.has(state);
  await driver.run(
    `UPDATE discovery_cycles SET state=?, updated_at=?, completed_at=CASE WHEN ? THEN ? ELSE NULL END,
       checkpoint_json=?, metrics_json=?, request_count=?, bytes_count=?, runtime_ms=?, error=?
     WHERE cycle_key=?`,
    [state, now, terminal ? 1 : 0, terminal ? now : null, JSON.stringify(checkpoint),
      JSON.stringify(metrics), Number(metrics.requests ?? 0), Number(metrics.bytes ?? 0),
      Number(metrics.runtime_ms ?? 0), error, cycleKey],
  );
  const row = await readCycle(driver, cycleKey);
  if (!row) throw new Error("The scheduled discovery checkpoint was not persisted.");
  return finishResult(row);
}

async function makeCandidateId(sourceId: string, evidenceUrl: string, domain: string): Promise<string> {
  return fingerprint(`${sourceId}\u0000${evidenceUrl}\u0000${domain.toLowerCase()}`);
}

async function persistSupportingEvidence(
  driver: D1Driver,
  evidenceRows: readonly (WikidataEmployerEvidence & { matched_leads: number })[],
  maxCandidates: number,
  ensureLease?: () => Promise<void>,
): Promise<number> {
  let updated = 0;
  for (const evidence of evidenceRows) {
    const domain = evidence.domain.toLowerCase().replace(/\.$/, "");
    if (!domain || !evidence.entity_url || !evidence.official_website ||
        normalizeDomain(evidence.official_website) !== domain) continue;
    const candidates = await driver.query<{ candidate_id: string; evidence_json: string }>(
      `SELECT candidate_id, evidence_json FROM discovery_candidates
       WHERE lower(domain)=? AND admission_state='awaiting_receipt'
       ORDER BY candidate_id LIMIT ?`,
      [domain, Math.max(0, maxCandidates - updated)],
    );
    for (const candidate of candidates) {
      if (updated >= maxCandidates) return updated;
      const record = parseJson<Record<string, unknown>>(candidate.evidence_json, {});
      const leadPayload = record.lead_payload && typeof record.lead_payload === "object" &&
        !Array.isArray(record.lead_payload) ? record.lead_payload as Record<string, unknown> : {};
      const support = {
        source_id: evidence.source_id,
        qid: evidence.qid,
        entity_url: evidence.entity_url,
        official_website: evidence.official_website,
        domain,
        exact_domain_match: true,
        ...(evidence.industry_labels?.length ? { industry_labels: evidence.industry_labels } : {}),
        ...(evidence.country_qid ? { country_qid: evidence.country_qid } : {}),
      };
      const existing = leadPayload.wikidata_employer_support;
      if (JSON.stringify(existing) === JSON.stringify(support)) continue;
      await ensureLease?.();
      await driver.run(
        "UPDATE discovery_candidates SET evidence_json=? WHERE candidate_id=? AND admission_state='awaiting_receipt'",
        [canonicalJson({ ...record, lead_payload: { ...leadPayload, wikidata_employer_support: support } }), candidate.candidate_id],
      );
      updated += 1;
    }
  }
  return updated;
}

async function persistCycleLeads(
  driver: D1Driver,
  leads: readonly import("./types").DiscoveryLead[],
  seenAt: string,
  maxCandidates: number,
  launchRegistry: LaunchRegistryIndex,
  ensureLease?: () => Promise<void>,
): Promise<{ leads: number; candidates: number }> {
  const bounded = leads.slice(0, maxCandidates);
  if (bounded.length) {
    const [control] = await driver.query<{ max_retained_candidates: number; max_retained_signals: number }>(
      "SELECT max_retained_candidates, max_retained_signals FROM discovery_control WHERE id=1",
    );
    const [candidateRows] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_candidates");
    const [signalRows] = await driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM signals");
    const candidateLimit = Math.min(control?.max_retained_candidates ?? 100_000, 100_000);
    const signalLimit = Math.min(control?.max_retained_signals ?? 100_000, 100_000);
    if (Number(candidateRows?.count ?? 0) + bounded.length > candidateLimit) {
      throw new Error("discovery_candidate_storage_full");
    }
    if (Number(signalRows?.count ?? 0) + bounded.length > signalLimit) {
      throw new Error("discovery_signal_storage_full");
    }
  }
  await ensureLease?.();
  await persistSignals(driver, bounded);
  let candidates = 0;
  for (const lead of bounded) {
    await ensureLease?.();
    const resolution = resolveBoardFromLinks(lead.links);
    const resolved = resolution.resolved ? resolution : null;
    let alreadyKnown = false;
    let launchRegistryMatch = false;
    const domain = lead.domain.toLowerCase().replace(/\.$/, "");
    launchRegistryMatch = launchRegistryContains(launchRegistry, domain, lead.employer);
    if (resolved) {
      const rows = await driver.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM board_sources WHERE
          (provider=? AND board_id=? AND board_id IS NOT NULL)
          OR (domain<>'' AND lower(domain)=?)`,
        [resolved.provider, resolved.board_id, domain],
      );
      alreadyKnown = Number(rows[0]?.n ?? 0) > 0;
    } else if (domain) {
      const rows = await driver.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM board_sources WHERE domain<>'' AND lower(domain)=?",
        [domain],
      );
      alreadyKnown = Number(rows[0]?.n ?? 0) > 0;
    }
    await ensureLease?.();
    await recordDiscoveryCandidate(driver, {
      candidate_id: await makeCandidateId(lead.source_id, lead.evidence_url, lead.domain),
      lead_id: lead.lead_id,
      source_id: lead.source_id,
      evidence_url: lead.evidence_url,
      employer: lead.employer,
      domain: lead.domain,
      sector: lead.sector,
      provider: resolved?.provider ?? null,
      board_id: resolved?.board_id ?? null,
      careers_url: resolved?.careers_url ?? null,
      resolution_state: resolution.resolved ? "resolved" : resolution.reason === "ambiguous" ? "ambiguous" : "unresolved",
      verification_state: resolved ? "not_checked" : "not_applicable",
      admission_state: launchRegistryMatch || alreadyKnown ? "not_eligible" : resolved ? "awaiting_receipt" : "not_eligible",
      evidence: {
        links: lead.links,
        lead_payload: lead.payload ?? {},
        resolution_candidates: resolution.candidates,
        structured: resolution.structured,
        launch_registry_match: launchRegistryMatch,
        permission_receipt_required: Boolean(resolved && !launchRegistryMatch && !alreadyKnown),
      },
      seen_at: seenAt,
    });
    candidates += 1;
  }
  return { leads: bounded.length, candidates };
}

/**
 * Advance one source slice of a scheduled cycle. Replays of a terminal key are
 * read-only; each source slice uses the existing collection permission gate and
 * every finished discovery cohort is handed to the approved-only ingest runner.
 */
export async function runScheduledDiscoveryStep(options: ScheduledCycleOptions): Promise<ScheduledCycleResult> {
  return runScheduledDiscoveryStepInternal(options);
}

async function runScheduledDiscoveryStepInternal(
  options: ScheduledCycleOptions,
  pilotRefreshAuthorization?: symbol,
): Promise<ScheduledCycleResult> {
  if (options.pilotExecution && pilotRefreshAuthorization !== PILOT_REFRESH_AUTHORIZATION) {
    throw new Error("activation_pilot_refresh_scope_unavailable");
  }
  if (!RUN_KEY_PATTERN.test(options.cycleKey)) throw new Error("Scheduled cycle key is invalid.");
  const now = options.now ?? (() => new Date().toISOString());
  const at = now();
  let launchRegistryIndex: LaunchRegistryIndex | null = null;
  const [activePilot] = await options.driver.query<{ activation_sha256: string; owner: string | null; lease_until: string | null }>(
    "SELECT activation_sha256, owner, lease_until FROM discovery_pilot_lock WHERE id=1",
  );
  const [window] = await options.driver.query<{ activation_sha256: string; window_active: number }>(
    "SELECT activation_sha256, window_active FROM discovery_pilot_budget WHERE id=1",
  );
  const pilotOwnsWindow = Boolean(activePilot?.owner && activePilot.lease_until && Date.parse(activePilot.lease_until) > Date.parse(at));
  const windowReserved = Number(window?.window_active ?? 0) === 1;
  if ((pilotOwnsWindow || windowReserved) && (!options.pilotExecution || options.pilotExecution.owner !== activePilot?.owner ||
      options.pilotExecution.activationSha256 !== activePilot?.activation_sha256 ||
      options.pilotExecution.activationSha256 !== window?.activation_sha256)) {
    return { cycle_key: options.cycleKey, state: "refused", replayed: false, checkpoint: {}, metrics: {},
      error: "discovery_pilot_window_reserved" };
  }
  if (options.pilotExecution && (!pilotOwnsWindow || !windowReserved || options.pilotExecution.owner !== activePilot?.owner ||
      options.pilotExecution.activationSha256 !== activePilot?.activation_sha256 ||
      options.pilotExecution.activationSha256 !== window?.activation_sha256)) {
    throw new Error("activation_pilot_lease_lost");
  }
  let row = await readCycle(options.driver, options.cycleKey);
  if (row && TERMINAL_CYCLE_STATES.has(String(row.state))) return finishResult(row, true);
  if (!row) {
    const [control] = await options.driver.query<{ max_retained_cycles: number }>(
      "SELECT max_retained_cycles FROM discovery_control WHERE id=1",
    );
    const [storedCycles] = await options.driver.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_cycles");
    const cycleLimit = Math.min(control?.max_retained_cycles ?? 10_000, 10_000);
    if (Number(storedCycles?.count ?? 0) >= cycleLimit) {
      return {
        cycle_key: options.cycleKey, state: "refused", replayed: false,
        checkpoint: {}, metrics: {}, error: "discovery_cycle_storage_full",
      };
    }
    try {
      await options.driver.run(
        `INSERT OR IGNORE INTO discovery_cycles
           (cycle_key, state, started_at, updated_at, checkpoint_json, metrics_json)
         SELECT ?, 'running', ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM discovery_cycles) < ?`,
        [options.cycleKey, at, at, JSON.stringify({ next_source_index: 0, completed_sources: [] }),
          JSON.stringify({ leads: 0, candidates: 0, requests: 0, bytes: 0, source_errors: 0, runtime_ms: 0 }), cycleLimit],
      );
    } catch {
      // A concurrent scheduler may have created this same durable key.
    }
    row = await readCycle(options.driver, options.cycleKey);
  }
  if (!row) {
    return {
      cycle_key: options.cycleKey, state: "refused", replayed: false,
      checkpoint: {}, metrics: {}, error: "discovery_cycle_storage_full",
    };
  }
  let checkpoint = parseJson<Record<string, unknown>>(row.checkpoint_json, { next_source_index: 0, completed_sources: [] });
  let metrics = parseJson<Record<string, unknown>>(row.metrics_json, { leads: 0, candidates: 0, requests: 0, bytes: 0, source_errors: 0, runtime_ms: 0 });
  const controlRows = await options.driver.query<{
    automation_enabled: number; admission_enabled: number; stopped: number;
    max_requests: number; max_bytes: number; max_runtime_ms: number; max_candidates: number;
  }>("SELECT * FROM discovery_control WHERE id=1");
  const control = controlRows[0];
  if (!control || !control.automation_enabled) {
    return saveCycle(options.driver, options.cycleKey, "refused", at, checkpoint, metrics,
      "Scheduled discovery is disabled pending an approved activation envelope.");
  }
  if (control.stopped) {
    return saveCycle(options.driver, options.cycleKey, "stopped", at, checkpoint, metrics,
      "Scheduled discovery stopped by the durable control record.");
  }
  const runtimeBudget = Math.min(options.maxRuntimeMs ?? control.max_runtime_ms, control.max_runtime_ms, 3_000_000);
  if (Date.parse(at) - Date.parse(String(row.started_at)) > runtimeBudget) {
    return saveCycle(options.driver, options.cycleKey, "partial", at, checkpoint, metrics,
      "The scheduled-cycle runtime budget was exhausted; the checkpoint remains available for a later cycle key.");
  }

  const lockOwner = crypto.randomUUID();
  const lockUntil = new Date(Date.parse(at) + runtimeBudget + 60_000).toISOString();
  const lockRows = await options.driver.query<{ owner: string }>(
    `UPDATE discovery_scheduler_lock SET cycle_key=?, owner=?, lease_until=?
     WHERE id=1 AND (owner IS NULL OR lease_until<=?) RETURNING owner`,
    [options.cycleKey, lockOwner, lockUntil, at],
  );
  if (!lockRows[0]) {
    const latest = await readCycle(options.driver, options.cycleKey);
    return latest ? finishResult(latest) : finishResult(row);
  }

  // Await every returned persistence promise inside this lease scope. A bare
  // return lets finally run first; if cleanup rejects, saveCycle is orphaned and
  // the caller may dispose its D1 owner while persistence is still in flight.
  try {
    row = await readCycle(options.driver, options.cycleKey);
    if (!row) throw new Error("Scheduled discovery cycle disappeared after the lease claim.");
    if (TERMINAL_CYCLE_STATES.has(String(row.state))) return finishResult(row, true);
    checkpoint = parseJson<Record<string, unknown>>(row.checkpoint_json, { next_source_index: 0, completed_sources: [] });
    metrics = parseJson<Record<string, unknown>>(row.metrics_json, { leads: 0, candidates: 0, requests: 0, bytes: 0, source_errors: 0, runtime_ms: 0 });
    const refreshedControlRows = await options.driver.query<typeof control>("SELECT * FROM discovery_control WHERE id=1");
    const currentControl = refreshedControlRows[0];
    if (!currentControl || !currentControl.automation_enabled) {
      return await saveCycle(options.driver, options.cycleKey, "refused", now(), checkpoint, metrics,
        "Scheduled discovery was disabled while waiting for the cycle lease.");
    }
    if (currentControl.stopped) {
      return await saveCycle(options.driver, options.cycleKey, "stopped", now(), checkpoint, metrics,
        "Scheduled discovery stopped by the durable control record.");
    }

    let stageStarted = performance.now();
    let stageRuntimeBase = Number(metrics.runtime_ms ?? 0);
    const ensureCycleActive = async (requestDelta = 0, byteDelta = 0) => {
      if (options.pilotExecution) {
        const nowAt = now();
        const leaseUntil = new Date(Math.min(Date.parse(options.pilotExecution.deadlineAt), Date.parse(nowAt) + 30_000)).toISOString();
        const [lease] = await options.driver.query<{ owner: string }>(
          `UPDATE discovery_pilot_lock SET lease_until=?
           WHERE id=1 AND activation_sha256=? AND owner=? AND lease_until>? AND deadline_at>?
           RETURNING owner`,
          [leaseUntil, options.pilotExecution.activationSha256, options.pilotExecution.owner, nowAt, nowAt],
        );
        if (!lease) throw new ScheduledCycleStopped("activation_pilot_lease_lost");
      }
      const [current] = await options.driver.query<typeof control>("SELECT * FROM discovery_control WHERE id=1");
      if (!current || !current.automation_enabled || current.stopped) {
        throw new ScheduledCycleStopped("discovery_global_stop_requested");
      }
      if (options.activationDeadline && Date.parse(now()) >= Date.parse(options.activationDeadline)) {
        throw new ScheduledCycleBudgetExceeded("discovery_activation_deadline_budget_exhausted");
      }
      if (stageRuntimeBase + performance.now() - stageStarted >= Math.min(runtimeBudget, current.max_runtime_ms)) {
        throw new ScheduledCycleBudgetExceeded("discovery_runtime_budget_exhausted");
      }
      const requestTotal = Number(metrics.requests ?? 0) + requestDelta;
      const byteTotal = Number(metrics.bytes ?? 0) + byteDelta;
      if (requestTotal > current.max_requests) {
        throw new ScheduledCycleBudgetExceeded("discovery_request_budget_exhausted");
      }
      if (byteTotal > current.max_bytes) throw new ScheduledCycleBudgetExceeded("discovery_cycle_byte_budget_exhausted");
    };
    const requestBudget = Math.min(currentControl.max_requests, 2_000, Math.max(1, options.maxRequests ?? 2_000));
    const byteBudget = Math.min(currentControl.max_bytes, 250_000_000, Math.max(1, options.maxBytes ?? 250_000_000));
    const candidateBudget = Math.min(currentControl.max_candidates, 1_000, Math.max(1, options.maxCandidates ?? 1_000));
    const scopePolicy = await scheduledPolicyForCycle(options.driver, options.sourceReceipts, options.pilotExecution);
    const receiptsById = new Map(options.sourceReceipts.map((receipt) => [receipt.source_id, receipt]));
    const requested = scopePolicy
      ? scopePolicy.permitted_sources.map((sourceId) => receiptsById.get(sourceId)!)
      : options.sourceReceipts.filter((receipt) => collectionGate(receipt).collect)
        .sort((a, b) => a.source_id.localeCompare(b.source_id));
    const allowedScopeSourceHosts = scopePolicy
      ? new Set(requested.map((receipt) => new URL(receipt.url).hostname.toLowerCase()))
      : null;
    const reviewed = await loadReviewedSourceReceipts(options.driver, requested.map((receipt) => receipt.source_id));
    if (reviewed.refusals.length) {
      return await saveCycle(options.driver, options.cycleKey, "refused", now(), checkpoint, metrics,
        reviewed.refusals.map((item) => item.verbatim).join("; ").slice(0, 500));
    }
    const reviewedById = new Map(reviewed.receipts.map((receipt) => [String(receipt.source_id), receipt]));
    const cleared: SourceReceipt[] = [];
    for (const receipt of requested) {
      const approved = reviewedById.get(receipt.source_id);
      if (!approved || canonicalJson(approved) !== canonicalJson(receipt)) {
        return await saveCycle(options.driver, options.cycleKey, "refused", now(), checkpoint, metrics,
          `The complete synchronized source receipt for "${receipt.source_id}" differs from the requested cycle input.`);
      }
      cleared.push(parseSourceReceipt(approved, cleared.length));
    }
    const index = Number(checkpoint.next_source_index ?? 0);
    if (index < cleared.length) {
      const receipt = cleared[index]!;
      const started = performance.now();
      stageStarted = started;
      stageRuntimeBase = Number(metrics.runtime_ms ?? 0);
      let callsThisSlice = 0;
      let bytesThisSlice = 0;
      const baseTransport = options.transport ?? createHttpTransport({
        ...(allowedScopeSourceHosts ? { allowedHosts: [...allowedScopeSourceHosts] } : {}),
        maxRequests: Math.max(1, requestBudget - Number(metrics.requests ?? 0)),
        maxTotalBytes: Math.max(1, byteBudget - Number(metrics.bytes ?? 0)),
        maxResponseBytes: Math.max(1, byteBudget - Number(metrics.bytes ?? 0)),
        timeoutMs: Math.min(10_000, runtimeBudget),
      });
      const transport: DiscoveryTransport = {
        requests: baseTransport.requests,
        get bytesRead() { return bytesThisSlice; },
        async get(url) {
          if (allowedScopeSourceHosts && !allowedScopeSourceHosts.has(new URL(url).hostname.toLowerCase())) {
            throw new Error("activation_collection_source_scope_violation");
          }
          await ensureCycleActive(callsThisSlice + 1, bytesThisSlice);
          const requestsBefore = baseTransport.requests.length;
          const bytesBefore = baseTransport.bytesRead ?? 0;
          let response: Awaited<ReturnType<DiscoveryTransport["get"]>> | undefined;
          try {
            response = await baseTransport.get(url);
            return response;
          } finally {
            const requestsMade = Math.max(1, baseTransport.requests.length - requestsBefore);
            const bytesRead = baseTransport.bytesRead === undefined
              ? (response ? new TextEncoder().encode(response.body).byteLength : 0)
              : Math.max(0, baseTransport.bytesRead - bytesBefore);
            callsThisSlice += requestsMade;
            bytesThisSlice += bytesRead;
            await ensureCycleActive(callsThisSlice, bytesThisSlice);
          }
        },
      };
      await ensureCycleActive();
      const sourceCycle = await runDiscoveryCycle({
        receipts: [receipt],
        transport,
        collectedAt: at,
        only: [receipt.source_id],
        collectors: options.collectors,
      });
      const outcome = sourceCycle.outcomes[0];
      const elapsed = Math.round(performance.now() - started);
      metrics.requests = Number(metrics.requests ?? 0) + callsThisSlice;
      metrics.bytes = Number(metrics.bytes ?? 0) + bytesThisSlice;
      metrics.runtime_ms = Number(metrics.runtime_ms ?? 0) + elapsed;
      const budgetError = outcome?.error && /_budget_exhausted|too_large/.test(outcome.error);
      if (budgetError) {
        return await saveCycle(options.driver, options.cycleKey, "partial", at, checkpoint, metrics, outcome?.error ?? "discovery budget exhausted");
      }
      await ensureCycleActive();
      launchRegistryIndex ??= await loadLaunchRegistryIndex(options.driver);
      const persisted = await persistCycleLeads(options.driver, sourceCycle.leads, at, candidateBudget, launchRegistryIndex, ensureCycleActive);
      const enrichedCandidates = await persistSupportingEvidence(
        options.driver, sourceCycle.supporting_evidence ?? [], candidateBudget, ensureCycleActive,
      );
      const completed = [...(Array.isArray(checkpoint.completed_sources) ? checkpoint.completed_sources : []), receipt.source_id];
      checkpoint.next_source_index = index + 1;
      checkpoint.completed_sources = completed;
      metrics.leads = Number(metrics.leads ?? 0) + persisted.leads;
      metrics.candidates = Number(metrics.candidates ?? 0) + persisted.candidates;
      metrics.supporting_evidence_candidates = Number(metrics.supporting_evidence_candidates ?? 0) + enrichedCandidates;
      if (outcome?.error) metrics.source_errors = Number(metrics.source_errors ?? 0) + 1;
      return await saveCycle(options.driver, options.cycleKey, "running", now(), checkpoint, metrics);
    }

    try {
      stageStarted = performance.now();
      stageRuntimeBase = Number(metrics.runtime_ms ?? 0);
      await ensureCycleActive();
      const allowance = (): NetworkAllowance => ({
        maxRequests: Math.max(0, Math.min(requestBudget, currentControl.max_requests) - Number(metrics.requests ?? 0)),
        maxBytes: Math.max(0, Math.min(byteBudget, currentControl.max_bytes) - Number(metrics.bytes ?? 0)),
        maxRuntimeMs: Math.max(1, runtimeBudget - stageRuntimeBase - (performance.now() - stageStarted)),
      });
      const admission = await admitVerifiedCandidates(options.driver, now(), allowance(), {
        verify: options.verifyCandidate,
        maxHostRequestsPerSecond: options.maxHostRequestsPerSecond,
        verificationTransport: options.verificationTransport,
        verificationHostPacer: options.verificationHostPacer,
        ensureActive: ensureCycleActive,
      });
      await ensureCycleActive(admission.requests, admission.bytes);
      metrics.net_new_admissions = admission.admissions.length;
      metrics.admissions = admission.admissions;
      metrics.admission_policy_state = admission.policy_state;
      metrics.awaiting_board_receipts = admission.waiting_for_receipt;
      metrics.admission_rejections = admission.rejected_candidates;
      metrics.requests = Number(metrics.requests ?? 0) + admission.requests;
      metrics.bytes = Number(metrics.bytes ?? 0) + admission.bytes;
      metrics.runtime_ms = stageRuntimeBase + Math.round(performance.now() - stageStarted);
      await ensureCycleActive();

      const refreshKey = `refresh:${options.cycleKey}`;
      if (!RUN_KEY_PATTERN.test(refreshKey)) throw new Error("Derived ingest run key is invalid.");
      stageStarted = performance.now();
      stageRuntimeBase = Number(metrics.runtime_ms ?? 0);
      const refreshAllowance = allowance();
      if (refreshAllowance.maxRequests < 1 || refreshAllowance.maxBytes < 1) {
        throw new ScheduledCycleBudgetExceeded("discovery_refresh_budget_exhausted");
      }
      if (options.pilotExecution && pilotRefreshAuthorization !== PILOT_REFRESH_AUTHORIZATION) {
        throw new Error("activation_pilot_refresh_scope_unavailable");
      }
      const refreshResult = await options.refreshApprovedBoards(
        refreshKey, refreshAllowance, ensureCycleActive, scopePolicy ?? undefined,
      );
      await ensureCycleActive();
      const refreshMetrics = refreshResult && typeof refreshResult === "object"
        ? refreshResult as Record<string, unknown> : {};
      const refreshSummaryBase = refreshMetrics.summary ?? refreshResult;
      metrics.refresh = refreshSummaryBase && typeof refreshSummaryBase === "object"
        ? { ...(refreshSummaryBase as Record<string, unknown>),
          ...(refreshMetrics.job_sector ? { job_sector: refreshMetrics.job_sector } : {}) }
        : { result: refreshSummaryBase };
      const refreshSummary = metrics.refresh as Record<string, unknown>;
      const refreshRequests = Number(refreshMetrics.requests ?? refreshSummary.requests ?? 0);
      const refreshBytes = Number(refreshMetrics.bytes ?? refreshSummary.bytes ?? 0);
      metrics.requests = Number(metrics.requests ?? 0) + refreshRequests;
      metrics.bytes = Number(metrics.bytes ?? 0) + refreshBytes;
      metrics.runtime_ms = stageRuntimeBase + Math.round(performance.now() - stageStarted);
      const partial = Number(metrics.source_errors ?? 0) > 0 || refreshSummary.status === "partial_success" ||
        refreshSummary.status === "failed";
      return await saveCycle(options.driver, options.cycleKey, partial ? "partial" : "completed", now(), checkpoint, metrics);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      if (error instanceof ScheduledCycleStopped || message.includes("stop_requested")) {
        return await saveCycle(options.driver, options.cycleKey, "stopped", now(), checkpoint, metrics, message);
      }
      if (error instanceof ScheduledCycleBudgetExceeded || message.includes("budget_exhausted")) {
        return await saveCycle(options.driver, options.cycleKey, "partial", now(), checkpoint, metrics, message);
      }
      return await saveCycle(options.driver, options.cycleKey, "failed", now(), checkpoint, metrics, message);
    }
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    if (error instanceof ScheduledCycleStopped || message.includes("stop_requested")) {
      return await saveCycle(options.driver, options.cycleKey, "stopped", now(), checkpoint, metrics, message);
    }
    if (error instanceof ScheduledCycleBudgetExceeded || message.includes("budget_exhausted")) {
      return await saveCycle(options.driver, options.cycleKey, "partial", now(), checkpoint, metrics, message);
    }
    return await saveCycle(options.driver, options.cycleKey, "failed", now(), checkpoint, metrics, message);
  } finally {
    const cleanupDriver = options.cleanupDriver ?? options.driver;
    await cleanupDriver.run(
      "UPDATE discovery_scheduler_lock SET cycle_key=NULL, owner=NULL, lease_until=NULL WHERE id=1 AND owner=? AND cycle_key=?",
      [lockOwner, options.cycleKey],
    );
    const [lock] = await cleanupDriver.query<{ cycle_key: string | null; owner: string | null }>(
      "SELECT cycle_key,owner FROM discovery_scheduler_lock WHERE id=1");
    if (!lock || lock.owner !== null || lock.cycle_key !== null) {
      throw new Error("activation_scheduler_lease_release_unverified");
    }
  }
}

/** Safe local-only runner around the existing full-board ingest seam. */
/**
 * Claim and execute at most one queued HTTP operation. The durable claim lease
 * is the single-work guard: concurrent scheduler invocations cannot double-fetch
 * a source for the same operation. GET status never calls this function.
 */
export async function runOneDiscoveryOperation(
  driver: D1Driver,
  options: {
    now?: () => string;
    transport?: DiscoveryTransport;
    verifyCandidate?: CandidateBoardVerifier;
    collectors?: Record<string, SourceCollector>;
    maxRequests?: number;
    maxBytes?: number;
    maxRuntimeMs?: number;
    maxCandidates?: number;
    maxHostRequestsPerSecond?: number;
    deadlineAt?: string;
    sourceReceipts?: readonly SourceReceipt[];
    pilotExecution?: ScheduledPilotExecution;
  } = {},
): Promise<DiscoveryOperation | null> {
  const now = options.now ?? (() => new Date().toISOString());
  const started = performance.now();
  const at = now();
  if (options.deadlineAt && Date.parse(at) >= Date.parse(options.deadlineAt)) return null;
  const [pilotLock] = await driver.query<{ activation_sha256: string; owner: string | null; lease_until: string | null }>(
    "SELECT activation_sha256, owner, lease_until FROM discovery_pilot_lock WHERE id=1",
  );
  const [window] = await driver.query<{ activation_sha256: string; window_active: number }>(
    "SELECT activation_sha256, window_active FROM discovery_pilot_budget WHERE id=1",
  );
  const pilotWindowActive = Boolean(pilotLock?.owner && pilotLock.lease_until && Date.parse(pilotLock.lease_until) > Date.parse(at));
  const windowReserved = Number(window?.window_active ?? 0) === 1;
  if ((pilotWindowActive || windowReserved) && (!options.pilotExecution ||
      options.pilotExecution.activationSha256 !== pilotLock?.activation_sha256 ||
      options.pilotExecution.owner !== pilotLock?.owner ||
      options.pilotExecution.activationSha256 !== window?.activation_sha256)) return null;
  if (options.pilotExecution && (!pilotWindowActive || !windowReserved ||
      options.pilotExecution.activationSha256 !== pilotLock?.activation_sha256 ||
      options.pilotExecution.owner !== pilotLock?.owner ||
      options.pilotExecution.activationSha256 !== window?.activation_sha256)) throw new Error("activation_pilot_lease_lost");
  const scopePolicy = await scheduledPolicyForCycle(driver, options.sourceReceipts ?? [], options.pilotExecution);
  const operation = await claimNextDiscoveryOperation(driver, at);
  if (!operation) return null;
  const controlRows = await driver.query<{
    automation_enabled: number; admission_enabled: number; stopped: number;
    max_requests: number; max_bytes: number; max_runtime_ms: number; max_candidates: number;
  }>("SELECT * FROM discovery_control WHERE id=1");
  const control = controlRows[0];
  if (operation.stop_requested || control?.stopped) {
    await completeClaimedOperation(driver, operation, {
      state: "stopped", stage: "stopped", checkpoint: { stopped_at: at },
    }, now());
    return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
  }
  if (!control?.automation_enabled) {
    await completeClaimedOperation(driver, operation, {
      state: "refused", stage: "policy_refusal",
      refusals: [{ reason: "safe_disabled", verbatim: "Scheduled discovery is disabled pending an approved activation envelope." }],
    }, now());
    return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
  }
  if (scopePolicy && operation.request.sources.some((sourceId) => !scopePolicy.permitted_sources.includes(sourceId))) {
    await completeClaimedOperation(driver, operation, {
      state: "refused", stage: "permission_refusal",
      refusals: [{
        reason: options.pilotExecution ? "activation_source_outside_policy" : "discovery_source_outside_policy",
        verbatim: options.pilotExecution
          ? "The requested source is outside the pilot's hash-bound admission scope."
          : "The requested source is outside the active hash-bound admission scope.",
      }],
    }, now());
    return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
  }
  const sources = await loadReviewedSourceReceipts(driver, operation.request.sources);
  if (sources.refusals.length) {
    await completeClaimedOperation(driver, operation, {
      state: "refused", stage: "permission_refusal", refusals: sources.refusals,
    }, now());
    return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
  }
  const criteriaResult = await searchOperationCriteria(driver, operation.request.criteria);
  if (!criteriaResult.ok) {
    await completeClaimedOperation(driver, operation, {
      state: "refused", stage: "criteria_refusal",
      refusals: [{ reason: "unsupported_criteria", verbatim: criteriaResult.message }],
    }, now());
    return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
  }
  const requestBudget = Math.min(control.max_requests, 24, Math.max(1, options.maxRequests ?? 24));
  const byteBudget = Math.min(control.max_bytes, 10_000_000, Math.max(1, options.maxBytes ?? 10_000_000));
  const candidateBudget = Math.min(control.max_candidates, 500, Math.max(1, options.maxCandidates ?? 500));
  const leaseMs = 60_000;
  const timeoutMs = Math.min(control.max_runtime_ms, 40_000, Math.max(1, options.maxRuntimeMs ?? 40_000));
  let bytes = 0;
  let operationRequests = 0;
  const ensureLease = async (requestTotal = operationRequests, byteTotal = bytes) => {
    const nowAt = now();
    if (options.deadlineAt && Date.parse(nowAt) >= Date.parse(options.deadlineAt)) {
      throw new OperationBudgetExceeded("discovery_activation_deadline_budget_exhausted");
    }
    const [lease] = await driver.query<{ state: string; stop_requested: number; lease_token: string | null; lease_until: string | null }>(
      "SELECT state, stop_requested, lease_token, lease_until FROM discovery_operations WHERE operation_id=?",
      [operation.operation_id],
    );
    const [current] = await driver.query<typeof control>("SELECT * FROM discovery_control WHERE id=1");
    if (options.pilotExecution) {
      const nowAt = now();
      const pilotLeaseUntil = new Date(Math.min(Date.parse(options.pilotExecution.deadlineAt), Date.parse(nowAt) + 30_000)).toISOString();
      const [pilotLease] = await driver.query<{ owner: string }>(
        `UPDATE discovery_pilot_lock SET lease_until=?
         WHERE id=1 AND activation_sha256=? AND owner=? AND lease_until>? AND deadline_at>?
         RETURNING owner`,
        [pilotLeaseUntil, options.pilotExecution.activationSha256, options.pilotExecution.owner, nowAt, nowAt],
      );
      if (!pilotLease) throw new OperationStopRequested("activation_pilot_lease_lost");
    }
    if (!lease || lease.state !== "running" || lease.lease_token !== operation.lease_token ||
        !lease.lease_until || Date.parse(lease.lease_until) <= Date.parse(nowAt)) {
      throw new Error("operation_lease_lost");
    }
    if (Number(lease.stop_requested) === 1 || !current?.automation_enabled || current.stopped) {
      throw new OperationStopRequested("operation_stop_requested");
    }
    if (performance.now() - started >= Math.min(timeoutMs, current.max_runtime_ms)) {
      throw new OperationBudgetExceeded("operation_runtime_budget_exhausted");
    }
    if (requestTotal > Math.min(requestBudget, current.max_requests)) {
      throw new OperationBudgetExceeded("discovery_request_budget_exhausted");
    }
    if (byteTotal > Math.min(byteBudget, current.max_bytes)) {
      throw new OperationBudgetExceeded("discovery_cycle_byte_budget_exhausted");
    }
    const renewed = await renewDiscoveryOperationLease(
      driver, operation.operation_id, operation.lease_token, nowAt, leaseMs,
    );
    if (!renewed) {
      const [fresh] = await driver.query<{ stop_requested: number; lease_token: string | null }>(
        "SELECT stop_requested, lease_token FROM discovery_operations WHERE operation_id=?",
        [operation.operation_id],
      );
      const [freshControl] = await driver.query<{ automation_enabled: number; stopped: number }>(
        "SELECT automation_enabled, stopped FROM discovery_control WHERE id=1",
      );
      if (Number(fresh?.stop_requested ?? 0) === 1 || !freshControl?.automation_enabled || freshControl?.stopped) {
        throw new OperationStopRequested("operation_stop_requested");
      }
      throw new Error("operation_lease_lost");
    }
  };
  const allowedScopeSourceHosts = scopePolicy
    ? new Set((options.sourceReceipts ?? [])
      .filter((receipt) => scopePolicy.permitted_sources.includes(receipt.source_id))
      .map((receipt) => new URL(receipt.url).hostname.toLowerCase()))
    : null;
  const transport = options.transport ?? createHttpTransport({
    ...(allowedScopeSourceHosts ? { allowedHosts: [...allowedScopeSourceHosts] } : {}),
    maxRequests: requestBudget,
    maxTotalBytes: byteBudget,
    maxResponseBytes: byteBudget,
    timeoutMs: Math.min(timeoutMs, 10_000),
    onRequestAttempt: async (_url, requestTotal, responseBytes) => ensureLease(requestTotal, responseBytes),
  });
  const bounded: DiscoveryTransport = {
    requests: transport.requests,
    get bytesRead() { return bytes; },
    async get(url) {
      if (allowedScopeSourceHosts && !allowedScopeSourceHosts.has(new URL(url).hostname.toLowerCase())) {
        throw new Error("activation_collection_source_scope_violation");
      }
      await ensureLease(operationRequests + 1, bytes);
      const requestsBefore = transport.requests.length;
      const bytesBefore = transport.bytesRead ?? 0;
      let response: Awaited<ReturnType<DiscoveryTransport["get"]>> | undefined;
      try {
        response = await transport.get(url);
        return response;
      } finally {
        const requestsMade = Math.max(1, transport.requests.length - requestsBefore);
        const bytesRead = transport.bytesRead === undefined
          ? (response ? new TextEncoder().encode(response.body).byteLength : 0)
          : Math.max(0, transport.bytesRead - bytesBefore);
        operationRequests += requestsMade;
        bytes += bytesRead;
        if (operationRequests > requestBudget) throw new OperationBudgetExceeded("discovery_request_budget_exhausted");
        if (bytes > byteBudget) throw new OperationBudgetExceeded("discovery_cycle_byte_budget_exhausted");
        await ensureLease(operationRequests, bytes);
      }
    },
  };
  try {
    await ensureLease();
    const result = await runDiscoveryCycle({
      receipts: sources.receipts as unknown as SourceReceipt[],
      transport: bounded,
      collectedAt: at,
      only: operation.request.sources,
      collectors: options.collectors,
    });
    await ensureLease();
    const launchRegistry = await loadLaunchRegistryIndex(driver);
    const persisted = await persistCycleLeads(driver, result.leads, now(), candidateBudget, launchRegistry, ensureLease);
    await ensureLease();
    const remaining: NetworkAllowance = {
      maxRequests: Math.max(0, requestBudget - operationRequests),
      maxBytes: Math.max(0, byteBudget - bytes),
      maxRuntimeMs: Math.max(1, timeoutMs - (performance.now() - started)),
    };
    const admission = await admitVerifiedCandidates(driver, now(), remaining, {
      verify: options.verifyCandidate,
      maxHostRequestsPerSecond: options.maxHostRequestsPerSecond,
      ensureActive: (requestDelta, byteDelta) => ensureLease(operationRequests + (requestDelta ?? 0), bytes + (byteDelta ?? 0)),
    });
    operationRequests += admission.requests;
    bytes += admission.bytes;
    await ensureLease(operationRequests, bytes);
    const errors = result.outcomes.filter((item) => item.error).map((item) => ({ source_id: item.source_id, error: item.error }));
    const [controlAfter] = await driver.query<{ admission_enabled: number }>(
      "SELECT admission_enabled FROM discovery_control WHERE id=1",
    );
    await completeClaimedOperation(driver, operation, {
      state: errors.length ? "failed" : "completed",
      stage: errors.length ? "source_error" : "completed",
      result: {
        criteria: operation.request.criteria,
        criteria_state: "applied to the current indexed-job search; employer lead candidates are listed separately and are not claimed to match job filters",
        current_matches: criteriaResult,
        source_outcomes: result.outcomes,
        leads_recorded: persisted.leads,
        board_candidates_recorded: persisted.candidates,
        net_new_admissions: admission.admissions.length,
        admissions: admission.admissions,
        admission_policy_state: admission.policy_state,
        launch_jobs_refreshed: false,
        board_refresh_pending: admission.admissions.length > 0,
        admission_policy_enabled: Boolean(controlAfter?.admission_enabled),
      },
      refusals: errors.map((item) => ({ source_id: item.source_id, reason: "source_error", verbatim: String(item.error ?? "source failed") })),
      checkpoint: { sources_completed: result.outcomes.map((item) => item.source_id) },
      requestCount: operationRequests,
      bytesCount: bytes,
      runtimeMs: Math.round(performance.now() - started),
    }, now());
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    if (message === "operation_lease_lost") return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
    const stopped = error instanceof OperationStopRequested || message.includes("stop_requested");
    await completeClaimedOperation(driver, operation, {
      state: stopped ? "stopped" : "failed",
      stage: stopped ? "stopped" : error instanceof OperationBudgetExceeded || message.includes("budget_exhausted")
        ? "budget_exhausted" : "operation_failed",
      refusals: stopped ? [] : [{ reason: "operation_failed", verbatim: message }],
      checkpoint: { stopped_at: stopped ? now() : undefined },
      requestCount: operationRequests,
      bytesCount: bytes,
      runtimeMs: Math.round(performance.now() - started),
    }, now());
  }
  return (await readOperationAfterTick(driver, operation.operation_id)) ?? operation;
}

async function searchOperationCriteria(
  driver: D1Driver,
  criteria: Record<string, string>,
): Promise<{ ok: true; total: number; ids: string[]; generated_at: string } | { ok: false; code: string; message: string }> {
  const url = new URL("https://index.invalid/api/v1/search");
  for (const [name, value] of Object.entries(criteria)) url.searchParams.set(name, value);
  const parsed = parseSearchParams(url);
  if (!parsed.ok) return { ok: false, code: parsed.failure.code, message: parsed.failure.message };
  const facets = [
    ["role_family", parsed.query.facets.roleFamily],
    ["sector", parsed.query.facets.sector],
    ["remote_status", parsed.query.facets.remoteStatus],
    ["employment_type", parsed.query.facets.employmentType],
  ] as const;
  const vocabulary = await readFacetVocabulary(driver);
  for (const [name, value] of facets) {
    if (value && !facetValueAllowed(name as OpenVocabularyParam, value, vocabulary[name] ?? [])) {
      return { ok: false, code: "invalid_parameter", message: `Unknown ${name} value \"${value}\".` };
    }
  }
  const result = await runSearch(driver, parsed.query);
  return { ok: true, total: result.total, ids: result.rows.map((row) => row.id), generated_at: result.generatedAt };
}

type OperationCompletion = Parameters<typeof completeDiscoveryOperation>[3];

async function completeClaimedOperation(
  driver: D1Driver,
  operation: DiscoveryOperation & { lease_token: string },
  outcome: OperationCompletion,
  now: string,
): Promise<boolean> {
  const inspect = async () => {
    const [row] = await driver.query<{ state: string; stop_requested: number; lease_token: string | null; lease_until: string | null }>(
      "SELECT state, stop_requested, lease_token, lease_until FROM discovery_operations WHERE operation_id=?",
      [operation.operation_id],
    );
    const [control] = await driver.query<{ automation_enabled: number; stopped: number }>(
      "SELECT automation_enabled, stopped FROM discovery_control WHERE id=1",
    );
    if (!row || row.state !== "running" || row.lease_token !== operation.lease_token ||
        !row.lease_until || Date.parse(row.lease_until) <= Date.parse(now)) {
      throw new Error("operation_lease_lost");
    }
    return { row, control };
  };
  const before = await inspect();
  const stopping = Number(before.row.stop_requested) === 1 || Number(before.control?.stopped ?? 0) === 1;
  const finalOutcome: OperationCompletion = stopping && outcome.state !== "stopped"
    ? { ...outcome, state: "stopped", stage: "stopped", result: {}, refusals: [],
      checkpoint: { ...(outcome.checkpoint ?? {}), stop_requested: true } }
    : outcome;
  const completed = await completeDiscoveryOperation(
    driver, operation.operation_id, operation.lease_token, finalOutcome, now,
  );
  if (completed) return true;
  const after = await inspect();
  if (Number(after.row.stop_requested) === 1 || Number(after.control?.stopped ?? 0) === 1 ||
      Number(after.control?.automation_enabled ?? 0) === 0) {
    return completeDiscoveryOperation(driver, operation.operation_id, operation.lease_token, {
      state: "stopped", stage: "stopped", checkpoint: { ...(outcome.checkpoint ?? {}), stop_requested: true },
      requestCount: outcome.requestCount, bytesCount: outcome.bytesCount, runtimeMs: outcome.runtimeMs,
    }, now);
  }
  throw new Error("operation_lease_lost");
}

async function readOperationAfterTick(driver: D1Driver, operationId: string): Promise<DiscoveryOperation | null> {
  const [row] = await driver.query<Record<string, unknown>>(
    `SELECT operation_id, state, stage, request_json, checkpoint_json, result_json,
       refusals_json, attempts, stop_requested, request_count, bytes_count,
       runtime_ms, created_at, updated_at, completed_at
     FROM discovery_operations WHERE operation_id=?`,
    [operationId],
  );
  if (!row) return null;
  const parse = <T>(value: unknown, fallback: T): T => {
    try { return JSON.parse(String(value)) as T; } catch { return fallback; }
  };
  return {
    operation_id: String(row.operation_id),
    state: row.state as DiscoveryOperation["state"],
    stage: String(row.stage),
    request: parse(row.request_json, { criteria: {}, max_operations: 1, sources: [] }),
    checkpoint: parse(row.checkpoint_json, {}),
    results: parse(row.result_json, {}),
    refusals: parse(row.refusals_json, []),
    attempts: Number(row.attempts ?? 0),
    stop_requested: Number(row.stop_requested ?? 0) === 1,
    request_count: Number(row.request_count ?? 0),
    bytes_count: Number(row.bytes_count ?? 0),
    runtime_ms: Number(row.runtime_ms ?? 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: row.completed_at == null ? null : String(row.completed_at),
  };
}

export async function runScheduledLocalCycle(input: {
  driver: D1Driver;
  cleanupDriver?: D1Driver;
  cycleKey: string;
  sourceReceipts: readonly SourceReceipt[];
  manifestPath: string;
  fixtures: boolean;
  transport?: DiscoveryTransport;
  now?: () => string;
  manifestEntries?: readonly ManifestBoard[];
  collectors?: Record<string, SourceCollector>;
  verifyCandidate?: CandidateBoardVerifier;
  verificationTransport?: NonNullable<Parameters<CandidateBoardVerifier>[5]>;
  verificationHostPacer?: NonNullable<Parameters<CandidateBoardVerifier>[6]>;
  maxRuntimeMs?: number;
  maxRequests?: number;
  maxBytes?: number;
  maxCandidates?: number;
  maxHostRequestsPerSecond?: number;
  activationDeadline?: string;
  pilotExecution?: ScheduledPilotExecution;
}): Promise<ScheduledCycleResult> {
  const transport = input.transport ?? (input.fixtures ? {
    requests: [] as string[],
    async get(url: string) { throw new TypeError(`fixture transport missing for ${url}`); },
  } : undefined);
  return runScheduledDiscoveryStepInternal({
    driver: input.driver,
    cleanupDriver: input.cleanupDriver,
    cycleKey: input.cycleKey,
    sourceReceipts: input.sourceReceipts,
    ...(transport ? { transport } : {}),
    now: input.now,
    collectors: input.collectors,
    verifyCandidate: input.verifyCandidate,
    verificationTransport: input.verificationTransport,
    verificationHostPacer: input.verificationHostPacer,
    maxRuntimeMs: input.maxRuntimeMs,
    maxRequests: input.maxRequests,
    maxBytes: input.maxBytes,
    maxCandidates: input.maxCandidates,
    maxHostRequestsPerSecond: input.maxHostRequestsPerSecond,
    activationDeadline: input.activationDeadline,
    pilotExecution: input.pilotExecution,
    refreshApprovedBoards: async (runKey, allowance, ensureActive, pilotPolicy) => {
      const manifestEntries = input.pilotExecution ?
        selectPilotLaunchRefreshEntries(pilotPolicy?.refresh_launch_providers ?
          input.manifestEntries ?? loadManifest(input.manifestPath) : [], pilotPolicy) :
        input.manifestEntries ? [...input.manifestEntries] : loadManifest(input.manifestPath);
      if (input.pilotExecution && (!pilotPolicy ||
          pilotPolicy.permitted_sources.length === 0 ||
          !pilotPolicy.permitted_providers.length)) {
        throw new Error("activation_pilot_refresh_scope_invalid");
      }
      const admitted = await input.driver.query<{
        provider: string; board_id: string; employer_domain: string; admission_source_id: string;
        admission_policy_version: string; receipt_origin: string; board_policy_sha256: string; board_domain: string;
        receipt_json: string; receipt_sha256: string;
        admission_json: string; admission_sha256: string;
      }>(
        `SELECT board_receipt.provider, board_receipt.board_id, board_receipt.domain AS board_domain,
           board_receipt.receipt_origin, board_receipt.policy_sha256 AS board_policy_sha256,
           admission.employer_domain, admission.source_id AS admission_source_id,
           admission.policy_version AS admission_policy_version,
           board_receipt.receipt_json, board_receipt.receipt_sha256,
           admission.receipt_json AS admission_json, admission.receipt_sha256 AS admission_sha256
         FROM discovery_board_receipts AS board_receipt
         JOIN discovery_admissions AS admission
           ON admission.provider=board_receipt.provider AND admission.board_id=board_receipt.board_id
         WHERE admission.cohort='net_new' AND board_receipt.receipt_origin IN ('discovery_review','admission_policy')
           AND board_receipt.review_status='approved'
           AND (board_receipt.receipt_origin='discovery_review' OR EXISTS (
             SELECT 1 FROM discovery_policy_grants AS grant_row
             JOIN discovery_control AS active_control ON active_control.id=1
             WHERE grant_row.policy_sha256=board_receipt.policy_sha256
               AND active_control.admission_policy_sha256=board_receipt.policy_sha256
               AND grant_row.revoked_at IS NULL
           ))`,
      );
      const sectorAdmissions: Array<{
        provider: string; boardId: string; employerDomain: string; policyHash: string; evidence: unknown;
      }> = [];
      const launchRegistry = input.pilotExecution ? await loadLaunchRegistryIndex(input.driver) : null;
      for (const row of admitted) {
        const entry = JSON.parse(row.receipt_json) as ManifestBoard;
        const audit = JSON.parse(row.admission_json) as Record<string, unknown>;
        if (await sha256(canonicalJson(entry)) !== row.receipt_sha256 ||
            await sha256(canonicalJson(audit)) !== row.admission_sha256 ||
            audit.board_receipt_sha256 !== row.receipt_sha256 || !entry.provider || !entry.board_id ||
            entry.review_status !== "approved") {
          throw new Error("admitted_board_receipt_checksum_mismatch");
        }
        if (input.pilotExecution) {
          if (!pilotPolicy) throw new Error("activation_pilot_refresh_scope_invalid");
          if (!pilotPolicy.permitted_sources.includes(row.admission_source_id) ||
              !pilotPolicy.permitted_providers.includes(entry.provider) ||
              audit.policy_sha256 !== input.pilotExecution.policySha256 ||
              audit.policy_version !== pilotPolicy.version ||
              row.admission_policy_version !== pilotPolicy.version) continue;
          if (audit.board_receipt_sha256 !== row.receipt_sha256 ||
              canonicalJson(audit.board_receipt) !== canonicalJson(entry) ||
              entry.provider !== row.provider || entry.board_id !== row.board_id ||
              normalizeDomain(entry.domain) !== normalizeDomain(row.employer_domain) ||
              normalizeDomain(row.board_domain) !== normalizeDomain(row.employer_domain) ||
              entry.permission?.access_mode !== "public_page") {
            throw new Error("admitted_board_receipt_scope_mismatch");
          }
          if (row.receipt_origin === "admission_policy") {
            const derivation = (entry as ManifestBoard & { policy_derivation?: Record<string, unknown> }).policy_derivation;
            if (row.board_policy_sha256 !== input.pilotExecution.policySha256 || !derivation ||
                derivation.policy_sha256 !== input.pilotExecution.policySha256 ||
                derivation.source_receipt_sha256 !== audit.source_receipt_sha256) {
              throw new Error("admitted_board_policy_receipt_mismatch");
            }
          } else if (row.receipt_origin !== "discovery_review") {
            continue;
          }
          const [sourceReceipt] = await input.driver.query<{ receipt_sha256: string }>(
            "SELECT receipt_sha256 FROM discovery_source_receipts WHERE source_id=?", [row.admission_source_id],
          );
          if (!sourceReceipt || audit.source_receipt_sha256 !== sourceReceipt.receipt_sha256) {
            throw new Error("admitted_board_source_receipt_mismatch");
          }
          if (launchRegistry && launchRegistryContains(launchRegistry, entry.domain, entry.employer)) continue;
        }
        const existing = manifestEntries.findIndex((candidate) =>
          candidate.provider === entry.provider && candidate.board_id === entry.board_id);
        if (existing >= 0) manifestEntries[existing] = entry;
        else manifestEntries.push(entry);
        sectorAdmissions.push({
          provider: row.provider,
          boardId: row.board_id,
          employerDomain: row.employer_domain,
          policyHash: String(audit.policy_sha256 ?? ""),
          evidence: audit.job_sector_evidence,
        });
      }
      const boundedManifestEntries = input.maxHostRequestsPerSecond === undefined ? manifestEntries :
        manifestEntries.map((entry) => ({
          ...entry,
          rate_limit: {
            ...entry.rate_limit,
            max_rps: Math.min(entry.rate_limit?.max_rps ?? input.maxHostRequestsPerSecond!,
              input.maxHostRequestsPerSecond!),
          },
        }));
      const allowedHosts = [...new Set(boundedManifestEntries.flatMap((entry) => {
        if (entry.review_status !== "approved" || !entry.provider || !entry.board_id) return [];
        try {
          const endpoint = entry.provider === "structured" ? entry.careers_url : canonicalEndpoint(entry.provider, entry.board_id);
          const url = new URL(endpoint);
          return url.protocol === "https:" ? [url.hostname.toLowerCase()] : [];
        } catch { return []; }
      }))];
      const network = createHttpTransport({
        allowedHosts,
        userAgent: CANONICAL_VERIFIER_USER_AGENT,
        maxRequests: allowance.maxRequests,
        maxTotalBytes: allowance.maxBytes,
        maxResponseBytes: Math.min(10_000_000, allowance.maxBytes),
        timeoutMs: Math.max(1, Math.min(15_000, allowance.maxRuntimeMs)),
        maxRedirects: 0,
        onRequestAttempt: async (url, requestCount, responseBytes) => {
          await ensureActive(requestCount, responseBytes);
          const host = new URL(url).hostname.toLowerCase();
          const [cooldown] = await input.driver.query<{ cooldown_until: string }>(
            "SELECT cooldown_until FROM discovery_host_cooldowns WHERE hostname=?", [host],
          );
          if (cooldown && cooldown.cooldown_until > (input.now?.() ?? new Date().toISOString())) {
            throw new Error("reviewed_provider_retry_after_cooldown");
          }
        },
      });
      const fetcher = (async (inputUrl: string | URL | Request, init?: RequestInit) => {
        if (init?.method && init.method.toUpperCase() !== "GET") throw new Error("discovery_ingest_method_refused");
        const url = inputUrl instanceof Request ? inputUrl.url : String(inputUrl);
        await ensureActive(network.requests.length + 1, network.bytesRead ?? 0);
        const response = await network.get(url);
        await ensureActive(network.requests.length, network.bytesRead ?? 0);
        return new Response(response.body || null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }) as typeof fetch;
      const result = await runIngestCycle({
        driver: input.driver,
        runKey,
        manifestEntries: boundedManifestEntries,
        manifestPath: input.manifestPath,
        fixtures: input.fixtures,
        writeBackManifest: false,
        fetcher,
        clock: input.now,
        pilotExecution: input.pilotExecution,
        maxCanonicalPostingsByProvider: input.pilotExecution && pilotPolicy ?
          Object.fromEntries(pilotPolicy.permitted_providers.flatMap((provider) => {
            const limit = pilotPolicy.provider_rules[provider]?.max_postings_per_board;
            return limit === undefined ? [] : [[provider, limit]];
          })) : undefined,
        logger: () => undefined,
      });
      const summary = result.summary as IngestRunSummary | null;
      const jobSectorSummary = await applyAdmittedJobSectors(
        input.driver, sectorAdmissions, async () => ensureActive(),
      );
      return {
        summary,
        job_sector: jobSectorSummary,
        requests: input.fixtures ? Number(summary?.requests ?? 0) : network.requests.length,
        bytes: input.fixtures ? Number(summary?.bytes ?? 0) : network.bytesRead ?? 0,
      };
    },
  }, input.pilotExecution ? PILOT_REFRESH_AUTHORIZATION : undefined);
}

/** An explicit pinned policy may refresh approved launch boards, without admitting them as net-new. */
export function selectPilotLaunchRefreshEntries(
  entries: readonly ManifestBoard[], policy: DiscoveryAdmissionPolicy | null | undefined,
): ManifestBoard[] {
  if (!policy?.refresh_launch_providers) return [];
  return entries.filter((entry) => entry.provider !== null && entry.review_status === "approved" &&
    entry.permission?.access_mode === "public_page" &&
    policy.refresh_launch_providers!.includes(entry.provider) &&
    policy.permitted_providers.includes(entry.provider) &&
    policy.provider_rules[entry.provider]?.max_postings_per_board !== undefined)
    .map((entry) => ({ ...entry, redistribution: "metadata_only" as const }));
}

/** Import helper for the local receipt-sync script and deterministic fixtures. */
export async function syncScheduledSourceReceipts(
  driver: D1Driver,
  receipts: readonly SourceReceipt[],
  at: string,
): Promise<number> {
  return persistReviewedSourceReceipts(driver, receipts as unknown as Record<string, unknown>[], at);
}
