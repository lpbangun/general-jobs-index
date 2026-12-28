// HTTP adapter for durable discovery operations. Request/status handling is
// database-only: scheduler work is never started by a GET or by query-time code.
import { createWorkerDb } from "./db";
import { respondWithEnvelope, respondWithError, successEnvelope } from "./envelope";
import {
  OPERATION_BODY_MAX_BYTES,
  OPERATION_ID_PATTERN,
  OPERATION_KEY_MAX_LENGTH,
  parseDiscoveryRequest,
  readDiscoveryOperation,
  requestDiscoveryStop,
  submitDiscoveryOperation,
} from "../discovery/operations";

function unknownQuery(url: URL): string | null {
  const keys = [...url.searchParams.keys()];
  return keys.length ? keys[0]! : null;
}

async function clientHash(request: Request): Promise<string> {
  const trustedEdgeAddress = request.headers.get("cf-connecting-ip")?.trim();
  const value = trustedEdgeAddress && trustedEdgeAddress.length <= 128 ? trustedEdgeAddress : "anonymous-client";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function methodError(allow: string): Response {
  return respondWithError(405, "method_not_allowed", "The discovery operation endpoint does not accept this method.", { allow });
}

const REQUEST_BODY_READ_TIMEOUT_MS = 5_000;

class RequestBodyFailure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "RequestBodyFailure";
  }
}

async function readBoundedBody(request: Request): Promise<Uint8Array> {
  const stream = request.body;
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      void reader.cancel("discovery request body read timed out").catch(() => undefined);
      reject(new RequestBodyFailure(408, "request_body_timeout", "The discovery request body was not received within five seconds."));
    }, REQUEST_BODY_READ_TIMEOUT_MS);
  });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), timeout]);
      if (timedOut) throw new RequestBodyFailure(408, "request_body_timeout", "The discovery request body was not received within five seconds.");
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > OPERATION_BODY_MAX_BYTES) {
        void reader.cancel("discovery request body exceeds the limit").catch(() => undefined);
        throw new RequestBodyFailure(413, "request_too_large", "The discovery request body exceeds the 16 KiB limit.");
      }
      chunks.push(part.value);
    }
  } catch (error) {
    if (error instanceof RequestBodyFailure) throw error;
    if (timedOut) throw new RequestBodyFailure(408, "request_body_timeout", "The discovery request body was not received within five seconds.");
    throw new RequestBodyFailure(400, "request_body_unreadable", "The discovery request body could not be read.");
  } finally {
    if (timer) clearTimeout(timer);
    try { reader.releaseLock(); } catch { /* A timed-out read is cancelled and the request is discarded. */ }
  }
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

function cancelBody(request: Request): void {
  void request.body?.cancel("discovery request body rejected").catch(() => undefined);
}

export async function handleDiscoveryRequest(
  request: Request,
  url: URL,
  env: Cloudflare.Env,
): Promise<Response> {
  if (request.method !== "POST") return methodError("POST");
  const unknown = unknownQuery(url);
  if (unknown) return respondWithError(400, "unknown_parameter", `Unknown query parameter \"${unknown}\".`);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return respondWithError(415, "unsupported_media_type", "Discovery requests require application/json.");
  }
  const length = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > OPERATION_BODY_MAX_BYTES) {
    cancelBody(request);
    return respondWithError(413, "request_too_large", "The discovery request body exceeds the 16 KiB limit.");
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBody(request);
  } catch (error) {
    if (error instanceof RequestBodyFailure) return respondWithError(error.status, error.code, error.message);
    return respondWithError(400, "request_body_unreadable", "The discovery request body could not be read.");
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return respondWithError(400, "invalid_json", "The discovery request body must be valid UTF-8 JSON.");
  }
  const parsed = parseDiscoveryRequest(body);
  if (!parsed.ok) return respondWithError(parsed.failure.status, parsed.failure.code, parsed.failure.message);
  const rawKey = request.headers.get("idempotency-key");
  if (rawKey !== null && (!rawKey.trim() || rawKey.length > OPERATION_KEY_MAX_LENGTH || !/^[A-Za-z0-9._:-]+$/.test(rawKey))) {
    return respondWithError(400, "invalid_idempotency_key", "The idempotency-key header must be 1..160 safe ASCII characters.");
  }
  const now = new Date().toISOString();
  const db = createWorkerDb(env.DB);
  const result = await submitDiscoveryOperation(
    db,
    parsed.value,
    await clientHash(request),
    rawKey,
    now,
  );
  if (result.status !== 202) {
    return respondWithError(result.failure.status, result.failure.code, result.failure.message, result.failure.status === 429 ? { "retry-after": "60" } : undefined);
  }
  return respondWithEnvelope(
    request,
    successEnvelope({ ...result.operation, replayed: result.replayed }, {
      next_cursor: null,
      total: 0,
      generated_at: result.operation.created_at,
    }),
    202,
  );
}

export async function handleDiscoveryOperation(
  request: Request,
  url: URL,
  env: Cloudflare.Env,
  operationId: string,
  action: "status" | "results" | "stop",
): Promise<Response> {
  if (action === "stop") {
    if (request.method !== "POST") return methodError("POST");
  } else if (request.method !== "GET" && request.method !== "HEAD") {
    return methodError("GET, HEAD");
  }
  const unknown = unknownQuery(url);
  if (unknown) return respondWithError(400, "unknown_parameter", `Unknown query parameter \"${unknown}\".`);
  if (!OPERATION_ID_PATTERN.test(operationId)) return respondWithError(404, "not_found", "No discovery operation with that id.");
  const db = createWorkerDb(env.DB);
  const operation = action === "stop"
    ? await requestDiscoveryStop(db, operationId, new Date().toISOString())
    : await readDiscoveryOperation(db, operationId);
  if (!operation) return respondWithError(404, "not_found", "No discovery operation with that id.");
  const data = action === "results"
    ? { operation_id: operation.operation_id, state: operation.state, results: operation.results, refusals: operation.refusals }
    : operation;
  return respondWithEnvelope(request, successEnvelope(data, {
    next_cursor: null,
    total: Array.isArray(operation.results.items) ? operation.results.items.length : 0,
    generated_at: operation.updated_at,
  }));
}
