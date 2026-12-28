// Durable public discovery-request contract. This module owns validation and
// persistence only; serving a request never executes a collector or board fetch.
import type { D1Driver } from "../db/d1-driver";
import { assertLaunchRegistryIntegrity, launchRegistryContains, loadLaunchRegistryIndex } from "./launch-registry";

export const OPERATION_CLIENT_LIMIT_PER_MINUTE = 5;
export const OPERATION_GLOBAL_LIMIT_PER_MINUTE = 50;
export const OPERATION_BODY_MAX_BYTES = 16_384;
export const OPERATION_KEY_MAX_LENGTH = 160;
export const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPERATION_CRITERIA = new Set([
  "q",
  "role_family",
  "sector",
  "remote_status",
  "employment_type",
  "provider",
  "board_id",
  "location",
  "status",
]);

export type DiscoveryCriteria = Record<string, string>;
export type DiscoveryRequest = {
  criteria: DiscoveryCriteria;
  max_operations: number;
  sources: string[];
};
export type DiscoveryRefusal = {
  source_id?: string;
  reason: string;
  verbatim: string;
};
export type DiscoveryOperation = {
  operation_id: string;
  state: "queued" | "running" | "completed" | "refused" | "failed" | "stopped" | "expired";
  stage: string;
  request: DiscoveryRequest;
  checkpoint: Record<string, unknown>;
  results: Record<string, unknown>;
  refusals: DiscoveryRefusal[];
  attempts: number;
  stop_requested: boolean;
  request_count: number;
  bytes_count: number;
  runtime_ms: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type ContractFailure = { status: number; code: string; message: string };
export type RequestParse = { ok: true; value: DiscoveryRequest } | { ok: false; failure: ContractFailure };
export type OperationSubmission =
  | { status: 202; operation: DiscoveryOperation; replayed: boolean }
  | { status: 409 | 429; failure: ContractFailure };

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failure(status: number, code: string, message: string): RequestParse {
  return { ok: false, failure: { status, code, message } };
}

export function parseDiscoveryRequest(value: unknown): RequestParse {
  if (!object(value)) return failure(400, "invalid_parameter", "The request body must be a JSON object.");
  if (Object.hasOwn(value, "upstream_url") || Object.hasOwn(value, "upstream_fixture")) {
    return failure(400, "ssrf_refused", "Caller-supplied upstream targets and redirect fixtures are not supported.");
  }
  for (const key of Object.keys(value)) {
    if (!["criteria", "max_operations", "sources"].includes(key)) {
      return failure(400, "unknown_parameter", `Unknown discovery request parameter \"${key}\".`);
    }
  }
  if (!object(value.criteria)) return failure(400, "invalid_parameter", "criteria must be an object of explicit supported fields.");
  const criteria: DiscoveryCriteria = {};
  for (const [key, raw] of Object.entries(value.criteria)) {
    if (!OPERATION_CRITERIA.has(key)) {
      return failure(400, "unknown_parameter", `Unknown discovery criterion \"${key}\".`);
    }
    if (typeof raw !== "string" || !raw.trim() || raw.length > 512) {
      return failure(400, "invalid_parameter", `criteria.${key} must be a non-empty string of at most 512 characters.`);
    }
    criteria[key] = raw.trim();
  }
  if (Object.hasOwn(value, "natural_language")) {
    return failure(400, "unknown_parameter", 'Unknown discovery request parameter "natural_language". Map the request to explicit criteria before submission.');
  }
  if (!Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > 3) {
    return failure(400, "invalid_parameter", "sources must list one to three reviewed source identifiers.");
  }
  const sources: string[] = [];
  for (const source of value.sources) {
    if (typeof source !== "string" || !/^[a-z0-9][a-z0-9._:-]{1,119}$/i.test(source)) {
      return failure(400, "invalid_parameter", "Each source must be a reviewed source identifier.");
    }
    if (sources.includes(source)) return failure(400, "invalid_parameter", `Duplicate source \"${source}\".`);
    sources.push(source);
  }
  const maxOperations = value.max_operations ?? 1;
  if (!Number.isInteger(maxOperations) || Number(maxOperations) < 1 || Number(maxOperations) > 3) {
    return failure(400, "invalid_parameter", "max_operations must be an integer between 1 and 3.");
  }
  if (sources.length > Number(maxOperations)) {
    return failure(400, "invalid_parameter", "max_operations must cover every requested source; no source is silently skipped.");
  }
  if (criteria.status && criteria.status !== "open") {
    return failure(400, "invalid_parameter", 'Discovery supports current open opportunities only; criteria.status must be "open".');
  }
  return { ok: true, value: { criteria, max_operations: Number(maxOperations), sources } };
}

async function validateReceipt(row: { source_id: string; receipt_json: string; receipt_sha256: string; access_mode?: string; reviewed_at?: string }):
  Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; reason: string }> {
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.receipt_json) as unknown;
    if (!object(parsed)) return { ok: false, reason: "reviewed source receipt is malformed" };
    value = parsed;
  } catch {
    return { ok: false, reason: "reviewed source receipt is not valid JSON" };
  }
  if (value.source_id !== row.source_id || typeof value.kind !== "string" || typeof value.url !== "string") {
    return { ok: false, reason: "reviewed source receipt identity is incomplete" };
  }
  for (const field of ["robots_url", "terms_url", "reviewed_by", "reviewed_at"]) {
    if (typeof value[field] !== "string" || !(value[field] as string).trim()) {
      return { ok: false, reason: `reviewed source receipt is missing ${field}` };
    }
  }
  if (typeof value.access_mode !== "string") {
    return { ok: false, reason: "reviewed source receipt is missing access_mode" };
  }
  if (value.access_mode !== row.access_mode || value.reviewed_at !== row.reviewed_at) {
    return { ok: false, reason: "reviewed source receipt mirror fields do not match its full record" };
  }
  if (await sha256(canonicalJson(value)) !== row.receipt_sha256) {
    return { ok: false, reason: "reviewed source receipt checksum does not match its full record" };
  }
  for (const field of ["url", "robots_url", "terms_url"]) {
    try {
      const parsed = new URL(String(value[field]));
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        return { ok: false, reason: `reviewed source receipt ${field} is not a safe https URL` };
      }
    } catch {
      return { ok: false, reason: `reviewed source receipt ${field} is not an absolute URL` };
    }
  }
  return { ok: true, value };
}

async function requestHasPermissionDenial(db: D1Driver, sources: readonly string[]): Promise<boolean> {
  if (!sources.length) return false;
  const rows = await db.query<{
    source_id: string; receipt_json: string; receipt_sha256: string;
    access_mode: string; reviewed_at: string;
  }>(
    `SELECT source_id, receipt_json, receipt_sha256, access_mode, reviewed_at
     FROM discovery_source_receipts WHERE source_id IN (${sources.map(() => "?").join(", ")})`,
    sources,
  );
  if (rows.length !== sources.length) return false;
  for (const row of rows) {
    const receipt = await validateReceipt(row);
    if (receipt.ok && receipt.value.access_mode !== "public_page") return true;
  }
  return false;
}

export async function loadReviewedSourceReceipts(
  db: D1Driver,
  sourceIds: readonly string[],
): Promise<{ receipts: Record<string, unknown>[]; refusals: DiscoveryRefusal[] }> {
  if (!sourceIds.length) return { receipts: [], refusals: [] };
  const rows = await db.query<{
    source_id: string; receipt_json: string; receipt_sha256: string;
    access_mode: string; reviewed_at: string;
  }>(
    `SELECT source_id, receipt_json, receipt_sha256, access_mode, reviewed_at
     FROM discovery_source_receipts WHERE source_id IN (${sourceIds.map(() => "?").join(", ")})`,
    sourceIds,
  );
  const bySource = new Map(rows.map((row) => [row.source_id, row]));
  const receipts: Record<string, unknown>[] = [];
  const refusals: DiscoveryRefusal[] = [];
  for (const sourceId of sourceIds) {
    const row = bySource.get(sourceId);
    if (!row) {
      refusals.push({ source_id: sourceId, reason: "receipt_missing", verbatim: `No complete synchronized review receipt exists for "${sourceId}" — source not fetched.` });
      continue;
    }
    const receipt = await validateReceipt(row);
    if (!receipt.ok) {
      refusals.push({ source_id: sourceId, reason: "invalid_receipt", verbatim: receipt.reason });
      continue;
    }
    if (receipt.value.access_mode !== "public_page") {
      const mode = String(receipt.value.access_mode);
      const reason = mode === "awaiting_permission" ? "awaiting permission" : mode === "manual_import" ? "manual import only" : "not cleared for collection";
      refusals.push({ source_id: sourceId, reason: "permission_denied", verbatim: `\"${sourceId}\" is ${reason} — reported only, never fetched` });
      continue;
    }
    receipts.push(receipt.value);
  }
  return { receipts, refusals };
}

export async function isLaunchRegistryEmployer(
  db: D1Driver,
  employerDomain: string,
  employer: string,
): Promise<boolean> {
  const index = await loadLaunchRegistryIndex(db);
  return launchRegistryContains(index, employerDomain, employer);
}

export async function persistReviewedSourceReceipts(
  db: D1Driver,
  receipts: readonly Record<string, unknown>[],
  syncedAt: string,
): Promise<number> {
  let changes = 0;
  for (const raw of receipts) {
    if (!object(raw) || typeof raw.source_id !== "string" || typeof raw.access_mode !== "string" || typeof raw.reviewed_at !== "string") {
      throw new Error("Cannot sync an incomplete reviewed source receipt.");
    }
    const receiptJson = JSON.stringify(raw);
    const hash = await sha256(canonicalJson(raw));
    const result = await db.run(
      `INSERT INTO discovery_source_receipts
         (source_id, receipt_json, receipt_sha256, access_mode, reviewed_at, synced_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET receipt_json=excluded.receipt_json,
         receipt_sha256=excluded.receipt_sha256, access_mode=excluded.access_mode,
         reviewed_at=excluded.reviewed_at, synced_at=excluded.synced_at
       WHERE discovery_source_receipts.receipt_sha256 != excluded.receipt_sha256`,
      [raw.source_id, receiptJson, hash, raw.access_mode, raw.reviewed_at, syncedAt],
    );
    changes += result.changes;
  }
  return changes;
}

function publicOperation(row: Record<string, unknown>): DiscoveryOperation {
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

async function loadOperation(db: D1Driver, operationId: string): Promise<DiscoveryOperation | null> {
  const rows = await db.query<Record<string, unknown>>(
    `SELECT operation_id, state, stage, request_json, checkpoint_json, result_json,
       refusals_json, attempts, stop_requested, request_count, bytes_count,
       runtime_ms, created_at, updated_at, completed_at
     FROM discovery_operations WHERE operation_id=?`,
    [operationId],
  );
  return rows[0] ? publicOperation(rows[0]) : null;
}

export async function submitDiscoveryOperation(
  db: D1Driver,
  request: DiscoveryRequest,
  clientHash: string,
  idempotencyKey: string | null,
  now: string,
  limits: { perClientPerMinute?: number; globalPerMinute?: number } = {},
): Promise<OperationSubmission> {
  await assertLaunchRegistryIntegrity(db);
  const [pilotWindow] = await db.query<{ window_active: number }>(
    "SELECT window_active FROM discovery_pilot_budget WHERE id=1",
  );
  if (Number(pilotWindow?.window_active ?? 0) === 1) {
    return { status: 429, failure: {
      status: 429,
      code: "activation_window_reserved",
      message: "A bounded discovery pilot owns the work queue; new discovery work is temporarily refused.",
    } };
  }
  const clientLimit = limits.perClientPerMinute ?? OPERATION_CLIENT_LIMIT_PER_MINUTE;
  const globalLimit = limits.globalPerMinute ?? OPERATION_GLOBAL_LIMIT_PER_MINUTE;
  const canonicalRequest = canonicalJson(request);
  const requestHash = await sha256(canonicalRequest);
  const idempotencyHash = idempotencyKey === null ? null : await sha256(idempotencyKey);
  const minuteStart = new Date(Date.parse(now) - 60_000).toISOString();
  const permissionDenialCandidate = await requestHasPermissionDenial(db, request.sources);
  const attempt = await db.batch([
    {
      sql: "DELETE FROM discovery_http_request_attempts WHERE attempted_at<?",
      params: [minuteStart],
    },
    {
      sql: `INSERT INTO discovery_http_request_attempts (attempt_id, client_hash, attempted_at)
        SELECT ?, ?, ?
        WHERE (SELECT COUNT(*) FROM discovery_http_request_attempts WHERE attempted_at>=?) < ?
          AND (
            (SELECT COUNT(*) FROM discovery_http_request_attempts WHERE client_hash=? AND attempted_at>=?) < ?
            OR (?=1 AND (SELECT COUNT(*) FROM discovery_operations
              WHERE client_hash=? AND created_at>=? AND refusals_json LIKE '%permission_denied%') < 1)
          )`,
      params: [crypto.randomUUID(), clientHash, now, minuteStart, globalLimit,
        clientHash, minuteStart, clientLimit, permissionDenialCandidate ? 1 : 0, clientHash, minuteStart],
    },
  ]);
  if (Number(attempt[1]?.changes ?? 0) !== 1) {
    const [global] = await db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM discovery_http_request_attempts WHERE attempted_at>=?", [minuteStart],
    );
    const [client] = await db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM discovery_http_request_attempts WHERE client_hash=? AND attempted_at>=?",
      [clientHash, minuteStart],
    );
    const isGlobal = Number(global?.count ?? 0) >= globalLimit;
    const isClient = Number(client?.count ?? 0) >= clientLimit;
    return {
      status: 429,
      failure: {
        status: 429,
        code: isGlobal ? "global_rate_limited" : "client_rate_limited",
        message: isGlobal ? "The shared discovery request budget is full; retry after the window." : "This client has reached its discovery request limit; retry after the window.",
      },
    };
  }
  if (idempotencyHash) {
    const existing = await db.query<Record<string, unknown>>(
      "SELECT operation_id, request_hash FROM discovery_operations WHERE client_hash=? AND idempotency_hash=?",
      [clientHash, idempotencyHash],
    );
    if (existing[0]) {
      if (existing[0].request_hash !== requestHash) {
        return { status: 409, failure: { status: 409, code: "idempotency_conflict", message: "This idempotency key was already used for a different request." } };
      }
      const operation = await loadOperation(db, String(existing[0].operation_id));
      if (!operation) throw new Error("Idempotency index refers to a missing operation.");
      return { status: 202, operation, replayed: true };
    }
  }

  const selectedReceipts = await db.query<{ source_id: string; receipt_json: string; receipt_sha256: string; access_mode: string; reviewed_at: string }>(
    `SELECT source_id, receipt_json, receipt_sha256, access_mode, reviewed_at FROM discovery_source_receipts
     WHERE source_id IN (${request.sources.map(() => "?").join(", ")})`,
    request.sources,
  );
  if (selectedReceipts.length !== request.sources.length) {
    return { status: 409, failure: { status: 409, code: "source_not_reviewed", message: "One or more sources do not have a complete synchronized review receipt." } };
  }
  const bySource = new Map(selectedReceipts.map((row) => [row.source_id, row]));
  const refusals: DiscoveryRefusal[] = [];
  for (const sourceId of request.sources) {
    const receiptRow = bySource.get(sourceId)!;
    const receipt = await validateReceipt(receiptRow);
    if (!receipt.ok) {
      refusals.push({ source_id: sourceId, reason: "invalid_receipt", verbatim: receipt.reason });
    } else if (receipt.value.access_mode !== "public_page") {
      const mode = String(receipt.value.access_mode);
      const reason = mode === "awaiting_permission" ? "awaiting permission" : mode === "manual_import" ? "manual import only" : "not cleared for collection";
      refusals.push({
        source_id: sourceId,
        reason: "permission_denied",
        verbatim: `\"${sourceId}\" is ${reason} — reported only, never fetched`,
      });
    }
  }
  const controlRows = await db.query<{
    automation_enabled: number; admission_enabled: number; stopped: number;
    max_retained_operations: number;
  }>(
    "SELECT automation_enabled, admission_enabled, stopped, max_retained_operations FROM discovery_control WHERE id=1",
  );
  const control = controlRows[0];
  if (control?.stopped) {
    refusals.push({ reason: "stop_control", verbatim: "Discovery processing is stopped by the durable control record." });
  } else if (!control || !control.automation_enabled) {
    refusals.push({ reason: "safe_disabled", verbatim: "Scheduled discovery is disabled pending an approved activation envelope." });
  }
  const state = refusals.length ? "refused" : "queued";
  const retainedOperationLimit = Math.min(control?.max_retained_operations ?? 10_000, 10_000);
  const id = crypto.randomUUID();
  const idempotencySql = idempotencyHash ? "?" : "NULL";
  const params: unknown[] = [
    id, clientHash, ...(idempotencyHash ? [idempotencyHash] : []), requestHash,
    JSON.stringify(request), state, state === "refused" ? "policy_refusal" : "queued",
    JSON.stringify({}), JSON.stringify({}), JSON.stringify(refusals), now, now,
  ];
  const permissionDenial = refusals.some((refusal) => refusal.reason === "permission_denied");
  // One stored terminal permission refusal is allowed independently of the
  // work-request rate limit so the caller receives the required verbatim denial;
  // repeated denied-source POSTs remain bounded and the global cap still applies.
  const clientGuard = permissionDenial
    ? `(SELECT COUNT(*) FROM discovery_operations WHERE client_hash=? AND created_at>=? AND refusals_json LIKE '%permission_denied%') < 1`
    : `(SELECT COUNT(*) FROM discovery_operations WHERE client_hash=? AND created_at>=?) < ?`;
  const keyClause = idempotencyHash ? "AND NOT EXISTS (SELECT 1 FROM discovery_operations WHERE client_hash=? AND idempotency_hash=?)" : "";
  if (idempotencyHash) params.push(clientHash, idempotencyHash);
  const insertion = await db.run(
    `INSERT INTO discovery_operations
      (operation_id, client_hash, idempotency_hash, request_hash, request_json,
       state, stage, checkpoint_json, result_json, refusals_json, created_at, updated_at, completed_at)
     SELECT ?, ?, ${idempotencySql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ?='refused' THEN ? ELSE NULL END
     WHERE (SELECT COUNT(*) FROM discovery_operations WHERE created_at>=?) < ?
       AND (SELECT COUNT(*) FROM discovery_operations) < ?
       AND ${clientGuard}
       ${keyClause}`,
    [
      ...params.slice(0, idempotencyHash ? 12 : 11),
      state,
      now,
      minuteStart,
      globalLimit,
      retainedOperationLimit,
      clientHash,
      minuteStart,
      ...(!permissionDenial ? [clientLimit] : []),
      ...(idempotencyHash ? [clientHash, idempotencyHash] : []),
    ],
  );
  if (insertion.changes === 0) {
    if (idempotencyHash) {
      const raced = await db.query<{ operation_id: string; request_hash: string }>(
        "SELECT operation_id, request_hash FROM discovery_operations WHERE client_hash=? AND idempotency_hash=?",
        [clientHash, idempotencyHash],
      );
      if (raced[0]) {
        if (raced[0].request_hash !== requestHash) {
          return { status: 409, failure: { status: 409, code: "idempotency_conflict", message: "This idempotency key was already used for a different request." } };
        }
        const operation = await loadOperation(db, raced[0].operation_id);
        if (operation) return { status: 202, operation, replayed: true };
      }
    }
    const [global] = await db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM discovery_operations WHERE created_at>=?",
      [minuteStart],
    );
    const [stored] = await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM discovery_operations");
    const [client] = await db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM discovery_operations WHERE client_hash=? AND created_at>=?",
      [clientHash, minuteStart],
    );
    const [permissionRefusals] = await db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM discovery_operations WHERE client_hash=? AND created_at>=? AND refusals_json LIKE '%permission_denied%'",
      [clientHash, minuteStart],
    );
    const isGlobal = Number(global?.count ?? 0) >= globalLimit;
    const isStorage = Number(stored?.count ?? 0) >= retainedOperationLimit;
    const isClient = permissionDenial
      ? Number(permissionRefusals?.count ?? 0) >= 1
      : Number(client?.count ?? 0) >= clientLimit;
    return {
      status: 429,
      failure: {
        status: 429,
        code: isStorage ? "operation_storage_full" : isGlobal ? "global_rate_limited" : "client_rate_limited",
        message: isStorage ? "The durable discovery operation store is full; new requests are stopped." : isGlobal ? "The shared discovery request budget is full; retry after the window." : isClient ? "This client has reached its discovery request limit; retry after the window." : "The discovery request could not be accepted; retry after the window.",
      },
    };
  }
  const operation = await loadOperation(db, id);
  if (!operation) throw new Error("A newly accepted operation could not be read back.");
  return { status: 202, operation, replayed: false };
}

export async function readDiscoveryOperation(db: D1Driver, operationId: string): Promise<DiscoveryOperation | null> {
  if (!OPERATION_ID_PATTERN.test(operationId)) return null;
  return loadOperation(db, operationId);
}

export async function requestDiscoveryStop(
  db: D1Driver,
  operationId: string,
  now: string,
): Promise<DiscoveryOperation | null> {
  if (!OPERATION_ID_PATTERN.test(operationId)) return null;
  await db.run(
    `UPDATE discovery_operations SET stop_requested=1, updated_at=?
     WHERE operation_id=? AND state IN ('queued','running')`,
    [now, operationId],
  );
  return loadOperation(db, operationId);
}

export async function claimNextDiscoveryOperation(
  db: D1Driver,
  now: string,
  leaseMs = 60_000,
): Promise<(DiscoveryOperation & { lease_token: string }) | null> {
  const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
  const leaseToken = crypto.randomUUID();
  const rows = await db.query<Record<string, unknown>>(
    `UPDATE discovery_operations
       SET state='running', stage='scheduled', attempts=attempts+1,
           lease_until=?, lease_token=?, updated_at=?
     WHERE operation_id=(
       SELECT operation_id FROM discovery_operations
       WHERE state='queued' OR (state='running' AND lease_until<=?)
       ORDER BY created_at, operation_id LIMIT 1
     )
       AND (state='queued' OR (state='running' AND lease_until<=?))
     RETURNING operation_id, state, stage, request_json, checkpoint_json, result_json,
       refusals_json, attempts, lease_token, stop_requested, request_count, bytes_count,
       runtime_ms, created_at, updated_at, completed_at`,
    [leaseUntil, leaseToken, now, now, now],
  );
  return rows[0] ? { ...publicOperation(rows[0]), lease_token: String(rows[0].lease_token) } : null;
}

export async function renewDiscoveryOperationLease(
  db: D1Driver,
  operationId: string,
  leaseToken: string,
  now: string,
  leaseMs = 60_000,
): Promise<boolean> {
  const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
  const result = await db.run(
    `UPDATE discovery_operations SET lease_until=?, updated_at=?
     WHERE operation_id=? AND state='running' AND lease_token=? AND lease_until>?
       AND stop_requested=0
       AND COALESCE((SELECT automation_enabled FROM discovery_control WHERE id=1), 0)=1
       AND COALESCE((SELECT stopped FROM discovery_control WHERE id=1), 1)=0`,
    [leaseUntil, now, operationId, leaseToken, now],
  );
  return result.changes === 1;
}

export async function completeDiscoveryOperation(
  db: D1Driver,
  operationId: string,
  leaseToken: string,
  outcome: { state: "completed" | "refused" | "failed" | "stopped"; stage: string; result?: Record<string, unknown>; refusals?: DiscoveryRefusal[]; checkpoint?: Record<string, unknown>; requestCount?: number; bytesCount?: number; runtimeMs?: number },
  now: string,
): Promise<boolean> {
  const result = await db.run(
    `UPDATE discovery_operations SET state=?, stage=?, result_json=?, refusals_json=?,
       checkpoint_json=?, request_count=request_count+?, bytes_count=bytes_count+?,
       runtime_ms=runtime_ms+?, updated_at=?, completed_at=?, lease_until=NULL, lease_token=NULL
     WHERE operation_id=? AND state='running' AND lease_token=? AND lease_until>?
       AND (?='stopped' OR
         (?='refused' AND stop_requested=0
           AND COALESCE((SELECT stopped FROM discovery_control WHERE id=1), 1)=0) OR
         (? IN ('completed','failed') AND stop_requested=0
           AND COALESCE((SELECT automation_enabled FROM discovery_control WHERE id=1), 0)=1
           AND COALESCE((SELECT stopped FROM discovery_control WHERE id=1), 1)=0))`,
    [
      outcome.state, outcome.stage, JSON.stringify(outcome.result ?? {}),
      JSON.stringify(outcome.refusals ?? []), JSON.stringify(outcome.checkpoint ?? {}),
      outcome.requestCount ?? 0, outcome.bytesCount ?? 0, outcome.runtimeMs ?? 0,
      now, now, operationId, leaseToken, now, outcome.state, outcome.state, outcome.state,
    ],
  );
  return result.changes === 1;
}

export async function recordDiscoveryCandidate(
  db: D1Driver,
  candidate: {
    candidate_id: string;
    lead_id: string;
    source_id: string;
    evidence_url: string;
    employer: string;
    domain?: string;
    sector?: string;
    provider?: string | null;
    board_id?: string | null;
    careers_url?: string | null;
    resolution_state: "unresolved" | "ambiguous" | "resolved";
    verification_state: "not_checked" | "verified" | "failed" | "not_applicable";
    admission_state: "not_eligible" | "awaiting_receipt" | "policy_disabled" | "admitted" | "retired" | "refused";
    evidence: Record<string, unknown>;
    seen_at: string;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO discovery_candidates
       (candidate_id, lead_id, source_id, evidence_url, employer, domain, sector,
        provider, board_id, careers_url, resolution_state, verification_state,
        admission_state, evidence_json, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, evidence_url, domain) DO UPDATE SET
       lead_id=excluded.lead_id, employer=excluded.employer, sector=excluded.sector,
       provider=excluded.provider, board_id=excluded.board_id,
       careers_url=excluded.careers_url, resolution_state=excluded.resolution_state,
       verification_state=CASE WHEN discovery_candidates.admission_state IN ('refused','retired','admitted') OR
         (discovery_candidates.verification_retry_at IS NOT NULL AND discovery_candidates.verification_retry_at>excluded.last_seen_at)
         THEN discovery_candidates.verification_state ELSE excluded.verification_state END,
       admission_state=CASE WHEN discovery_candidates.admission_state IN ('refused','retired','admitted')
         THEN discovery_candidates.admission_state ELSE excluded.admission_state END,
       evidence_json=CASE WHEN discovery_candidates.admission_state IN ('refused','retired','admitted') OR
         (discovery_candidates.verification_retry_at IS NOT NULL AND discovery_candidates.verification_retry_at>excluded.last_seen_at)
         THEN discovery_candidates.evidence_json ELSE excluded.evidence_json END,
       last_seen_at=excluded.last_seen_at`,
    [candidate.candidate_id, candidate.lead_id, candidate.source_id, candidate.evidence_url,
      candidate.employer, candidate.domain ?? "", candidate.sector ?? "", candidate.provider ?? null,
      candidate.board_id ?? null, candidate.careers_url ?? null, candidate.resolution_state,
      candidate.verification_state, candidate.admission_state, JSON.stringify(candidate.evidence),
      candidate.seen_at, candidate.seen_at],
  );
}

export async function storeEmployerSizeEvidence(
  db: D1Driver,
  evidence: {
    evidence_id: string;
    employer_domain: string;
    evidence_url: string;
    source_id: string;
    evidence_kind: string;
    headcount_min?: number | null;
    headcount_max?: number | null;
    source_text?: string;
    receipt_sha256: string;
    observed_at: string;
  },
): Promise<void> {
  const domain = evidence.employer_domain.toLowerCase();
  const sourceText = evidence.source_text?.trim() ?? "";
  if (!/^[A-Za-z0-9._:-]{1,256}$/.test(evidence.evidence_id) || sourceText.length > 4096 ||
      !Number.isFinite(Date.parse(evidence.observed_at)) ||
      (evidence.headcount_min != null && (!Number.isInteger(evidence.headcount_min) || evidence.headcount_min < 0)) ||
      (evidence.headcount_max != null && (!Number.isInteger(evidence.headcount_max) || evidence.headcount_max < 0))) {
    throw new Error("Size evidence exceeds its bounded identity, text, time or headcount contract.");
  }
  let evidenceUrl: URL;
  try { evidenceUrl = new URL(evidence.evidence_url); } catch { throw new Error("Size facts require an absolute evidence URL."); }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) || evidenceUrl.protocol !== "https:" || evidenceUrl.username || evidenceUrl.password || !evidence.source_id || !evidence.receipt_sha256 || !evidence.source_text?.trim() || (evidence.headcount_min == null && evidence.headcount_max == null)) {
    throw new Error("Size facts require an employer domain, headcount evidence, full source receipt and secure evidence URL.");
  }
  const receiptRows = await db.query<{ source_id: string; receipt_json: string; receipt_sha256: string; access_mode: string; reviewed_at: string }>(
    "SELECT source_id, receipt_json, receipt_sha256, access_mode, reviewed_at FROM discovery_source_receipts WHERE source_id=?",
    [evidence.source_id],
  );
  const receipt = receiptRows[0] ? await validateReceipt(receiptRows[0]) : { ok: false as const, reason: "source receipt missing" };
  if (!receipt.ok || receiptRows[0]?.receipt_sha256 !== evidence.receipt_sha256 || receipt.value.access_mode !== "public_page") {
    throw new Error("Size evidence source lacks a matching complete public-page receipt.");
  }
  const existingEvidence = await db.query<{
    employer_domain: string; evidence_url: string; source_id: string; evidence_kind: string;
    headcount_min: number | null; headcount_max: number | null; source_text: string;
    receipt_sha256: string; observed_at: string;
  }>(
    `SELECT employer_domain, evidence_url, source_id, evidence_kind, headcount_min,
       headcount_max, source_text, receipt_sha256, observed_at
     FROM employer_size_evidence WHERE evidence_id=?`,
    [evidence.evidence_id],
  );
  if (existingEvidence[0]) {
    const current = existingEvidence[0];
    const identical = current.employer_domain === domain && current.evidence_url === evidence.evidence_url &&
      current.source_id === evidence.source_id && current.evidence_kind === evidence.evidence_kind &&
      current.headcount_min === (evidence.headcount_min ?? null) && current.headcount_max === (evidence.headcount_max ?? null) &&
      current.source_text === sourceText && current.receipt_sha256 === evidence.receipt_sha256 && current.observed_at === evidence.observed_at;
    if (!identical) throw new Error("Size evidence identifier is already bound to a different immutable receipt.");
    return;
  }
  const [control] = await db.query<{ max_retained_size_evidence: number }>(
    "SELECT max_retained_size_evidence FROM discovery_control WHERE id=1",
  );
  const [stored] = await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM employer_size_evidence");
  const evidenceLimit = Math.min(control?.max_retained_size_evidence ?? 10_000, 10_000);
  if (Number(stored?.count ?? 0) >= evidenceLimit) {
    throw new Error("employer_size_evidence_storage_full");
  }
  await db.run(
    `INSERT INTO employer_size_evidence
       (evidence_id, employer_domain, evidence_url, source_id, evidence_kind,
        headcount_min, headcount_max, source_text, receipt_sha256, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(evidence_id) DO NOTHING`,
    [evidence.evidence_id, domain, evidence.evidence_url,
      evidence.source_id, evidence.evidence_kind, evidence.headcount_min ?? null,
      evidence.headcount_max ?? null, sourceText, evidence.receipt_sha256,
      evidence.observed_at],
  );
}
