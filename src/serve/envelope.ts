// Response envelope, strong ETag and conditional-request handling
// (architecture.md §10; decision #12).
//
// Every JSON response uses one of two shapes:
//
//   success: { "data": ..., "page": { next_cursor, total, generated_at }, "schema_version": "gji.v1" }
//   error:   { "error": { code, message }, "schema_version": "gji.v1" }
//
// A 200 carries a STRONG, quoted ETag derived from the exact response bytes, so
// the compact and `fields=full` representations of the same query can never
// share a validator. A matching `If-None-Match` answers 304 with an empty body
// and the same ETag.
export const SCHEMA_VERSION = "gji.v1";

export type PageInfo = {
  next_cursor: string | null;
  total: number;
  generated_at: string;
};

export type ErrorEnvelope = {
  error: { code: string; message: string };
  schema_version: string;
};

export type SuccessEnvelope<T> = {
  data: T;
  page: PageInfo;
  schema_version: string;
};

/** Build the success envelope in its documented key order. */
export function successEnvelope<T>(data: T, page: PageInfo): SuccessEnvelope<T> {
  return { data, page, schema_version: SCHEMA_VERSION };
}

/** Build the error envelope in its documented key order. */
export function errorEnvelope(code: string, message: string): ErrorEnvelope {
  return { error: { code, message }, schema_version: SCHEMA_VERSION };
}

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";

/** Strong ETag over the exact response body bytes. */
export async function strongEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `"${hex}"`;
}

/**
 * Does an `If-None-Match` header select `etag`?
 *
 * Accepts a comma-separated list, `*` and weak (`W/`) forms; the comparison is
 * otherwise exact — a validator from a different query or representation never
 * matches.
 */
export function ifNoneMatchSelects(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    if (!value) return false;
    if (value === "*") return true;
    const strong = value.startsWith("W/") ? value.slice(2) : value;
    return strong === etag;
  });
}

/**
 * Answer with an envelope: strong ETag on every 200, 304 on a matching
 * conditional request, and an empty body for HEAD (same headers as GET).
 */
export async function respondWithEnvelope(
  request: Request,
  payload: unknown,
  status = 200,
): Promise<Response> {
  const body = JSON.stringify(payload);
  const etag = await strongEtag(body);
  if (status === 200 && ifNoneMatchSelects(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag } });
  }
  const headers = new Headers({
    "content-type": JSON_CONTENT_TYPE,
    etag,
    "content-length": String(new TextEncoder().encode(body).length),
  });
  const isHead = request.method.toUpperCase() === "HEAD";
  return new Response(isHead ? null : body, { status, headers });
}

/** Answer with the error envelope (no ETag: errors are not representations). */
export function respondWithError(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(errorEnvelope(code, message)), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE, ...(extraHeaders ?? {}) },
  });
}

/**
 * Answer with a plain-text representation (`/llms.txt`, VAL-READ-032/037).
 *
 * The conditional-request rules are the same ones the JSON envelope follows:
 * a strong ETag over the exact bytes, 304 with an empty body on a matching
 * `If-None-Match`, and an empty body for HEAD with GET's headers.
 */
export async function respondWithHtml(
  request: Request,
  body: string,
  status = 200,
): Promise<Response> {
  const etag = await strongEtag(body);
  if (status === 200 && ifNoneMatchSelects(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag } });
  }
  const headers = new Headers({
    "content-type": HTML_CONTENT_TYPE,
    etag,
    "content-length": String(new TextEncoder().encode(body).length),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  const isHead = request.method.toUpperCase() === "HEAD";
  return new Response(isHead ? null : body, { status, headers });
}

export async function respondWithText(
  request: Request,
  body: string,
  status = 200,
): Promise<Response> {
  const etag = await strongEtag(body);
  if (status === 200 && ifNoneMatchSelects(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { etag } });
  }
  const headers = new Headers({
    "content-type": TEXT_CONTENT_TYPE,
    etag,
    "content-length": String(new TextEncoder().encode(body).length),
  });
  const isHead = request.method.toUpperCase() === "HEAD";
  return new Response(isHead ? null : body, { status, headers });
}
