// The read API Worker (architecture.md §8): a pure request handler over D1.
//
// This file is the router and the route handlers; the parameter allowlist lives
// in `params.ts`, the envelope/ETag rules in `envelope.ts`, the row projection in
// `rows.ts`, the search SQL in `search.ts`, the change feed in `changes.ts`, the
// coverage aggregates in `coverage.ts` and the `/llms.txt` body in `llms.ts`.
// Nothing here (or anywhere under
// `src/serve/`) reaches the network: every byte served comes from the D1 binding
// (VAL-INV-010 — the sweep and the fetch-thrower test both enforce it).
//
// Type note: tsconfig enables `types: ["node"]`, so the ambient `Request`/
// `Response` types are Node's own shapes and Cloudflare runtime types are
// imported explicitly where needed. The default export is typed structurally
// instead of with `ExportedHandler`, whose handler type expects workerd's own
// `Response` class.
import { createWorkerDb } from "./db";
import { respondWithEnvelope, respondWithError, respondWithText, successEnvelope } from "./envelope";
import { ChangeFeedError } from "../lib/change-feed";
import { LLMS_TXT } from "./llms";
import { mapChangeFeedError, readChanges } from "./changes";
import { coverageMeasurementTime, readCoverage } from "./coverage";
import { handleDiscoveryOperation, handleDiscoveryRequest } from "./discovery";
import { handleHome } from "./home";
import {
  facetValueAllowed,
  OPEN_VOCABULARY_PARAMS,
  parseSearchParams,
  type OpenVocabularyParam,
  type SearchQuery,
} from "./params";
import { projectJobRow } from "./rows";
import { readFacetVocabulary, readJobById, readWatermark, runSearch } from "./search";

/** Stable job ids are opaque, but never whitespace/percent-encoded garbage. */
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.replace(/\/+$/, "");
  return pathname;
}

function methodAllowed(request: Request): boolean {
  const method = request.method.toUpperCase();
  return method === "GET" || method === "HEAD";
}

function methodNotAllowed(): Response {
  return respondWithError(405, "method_not_allowed", "This endpoint answers GET and HEAD only.", {
    allow: "GET, HEAD",
  });
}

/**
 * Reject facet values the index does not know (decision #8).
 *
 * The vocabulary is read from the index itself, so a role family, sector or
 * employment type becomes filterable by existing in the DATA — there is no
 * family-keyed branch on the query path.
 */
async function facetFailure(
  db: ReturnType<typeof createWorkerDb>,
  query: SearchQuery,
): Promise<{ code: string; message: string } | null> {
  const present: Array<[OpenVocabularyParam, string | null]> = [
    ["role_family", query.facets.roleFamily],
    ["sector", query.facets.sector],
    ["remote_status", query.facets.remoteStatus],
    ["employment_type", query.facets.employmentType],
  ];
  const requested = present.filter((entry): entry is [OpenVocabularyParam, string] => entry[1] !== null);
  if (!requested.length) return null;
  const vocabulary = await readFacetVocabulary(db);
  for (const [param, value] of requested) {
    if (!facetValueAllowed(param, value, vocabulary[param] ?? [])) {
      return {
        code: "invalid_parameter",
        message: `Unknown ${param} value "${value}".`,
      };
    }
  }
  return null;
}

async function handleSearch(request: Request, url: URL, env: Cloudflare.Env): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  const parsed = parseSearchParams(url);
  if (!parsed.ok) return respondWithError(400, parsed.failure.code, parsed.failure.message);
  const db = createWorkerDb(env.DB);
  const invalid = await facetFailure(db, parsed.query);
  if (invalid) return respondWithError(400, invalid.code, invalid.message);
  const result = await runSearch(db, parsed.query);
  const data = result.rows.map((row) => ({
    ...projectJobRow(row, parsed.query.fields),
    ...(parsed.query.freshness ? {
      currently_verified_open: row.currently_verified_open === 1,
      freshness_measured_at: result.freshnessMeasuredAt,
    } : {}),
  }));
  const response = await respondWithEnvelope(
    request,
    successEnvelope(data, {
      next_cursor: result.nextCursor,
      total: result.total,
      generated_at: result.generatedAt,
    }),
  );
  if (parsed.query.freshness) {
    // Clock-dependent claims must be re-evaluated, even for HEAD/304/empty sets.
    response.headers.set("cache-control", "no-store");
    response.headers.set("x-freshness-measured-at", result.freshnessMeasuredAt!);
  }
  return response;
}

async function handleJobDetail(
  request: Request,
  url: URL,
  env: Cloudflare.Env,
  jobId: string,
): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  for (const key of url.searchParams.keys()) {
    if (key !== "fields") {
      return respondWithError(400, "unknown_parameter", `Unknown query parameter "${key}".`);
    }
  }
  if (url.searchParams.getAll("fields").length > 1) {
    return respondWithError(
      400,
      "unknown_parameter",
      'Query parameter "fields" was supplied more than once.',
    );
  }
  const fields = url.searchParams.get("fields");
  if (fields !== null && fields !== "full") {
    return respondWithError(400, "invalid_parameter", 'The fields parameter accepts only "full".');
  }
  if (!JOB_ID_PATTERN.test(jobId)) {
    return respondWithError(404, "not_found", "No job with that id.");
  }
  const db = createWorkerDb(env.DB);
  const row = await readJobById(db, jobId);
  if (!row) return respondWithError(404, "not_found", "No job with that id.");
  const data = projectJobRow(row, fields === "full" ? "full" : "compact");
  const generatedAt = await readWatermark(db);
  return respondWithEnvelope(
    request,
    successEnvelope(data, { next_cursor: null, total: 1, generated_at: generatedAt }),
  );
}

/**
 * First query parameter outside `allowed` (a repeated name counts), or null.
 *
 * The allowlist is strict on every route: an unrecognized parameter is a 400,
 * never a silently ignored filter (decision #7).
 */
function unknownQueryParam(url: URL, allowed: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || seen.has(key)) return key;
    seen.add(key);
  }
  return null;
}

function rejectUnknownParam(url: URL, allowed: readonly string[]): Response | null {
  const unknown = unknownQueryParam(url, allowed);
  if (!unknown) return null;
  return respondWithError(400, "unknown_parameter", `Unknown query parameter "${unknown}".`);
}

/**
 * `GET /api/v1/changes` — the ported change feed (decision #4).
 *
 * The ported reader owns the cursor, the exclusive `(occurred_at, id)`
 * predicate, the limit bounds and the 410 `checkpoint_expired` throw; the only
 * thing this route decides is how a `ChangeFeedError` becomes an HTTP response.
 */
async function handleChanges(request: Request, url: URL, env: Cloudflare.Env): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  const db = createWorkerDb(env.DB);
  try {
    const result = await readChanges(db, url.searchParams);
    return respondWithEnvelope(
      request,
      successEnvelope(result.rows, {
        next_cursor: result.nextCursor,
        total: result.total,
        generated_at: result.generatedAt,
      }),
    );
  } catch (error) {
    if (error instanceof ChangeFeedError) {
      const failure = mapChangeFeedError(error);
      return respondWithError(failure.status, failure.code, failure.message);
    }
    throw error;
  }
}

/** `GET /api/v1/coverage` — the index's coverage counts (decision #16). */
async function handleCoverage(request: Request, url: URL, env: Cloudflare.Env): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  const rejected = rejectUnknownParam(url, []);
  if (rejected) return rejected;
  const db = createWorkerDb(env.DB);
  const result = await readCoverage(db, await readWatermark(db), coverageMeasurementTime());
  return respondWithEnvelope(
    request,
    successEnvelope(result.coverage, {
      next_cursor: null,
      total: result.total,
      generated_at: result.generatedAt,
    }),
  );
}

/** `GET /llms.txt` — the checked-in dataset document, as plain text. */
async function handleLlms(request: Request, url: URL): Promise<Response> {
  if (!methodAllowed(request)) return methodNotAllowed();
  const rejected = rejectUnknownParam(url, []);
  if (rejected) return rejected;
  return respondWithText(request, LLMS_TXT);
}

const handler = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);
  if (path === "/") return handleHome(request, url, env);
  if (path === "/api/v1/discovery/requests") return handleDiscoveryRequest(request, url, env);
  const operationPrefix = "/api/v1/discovery/requests/";
  if (path.startsWith(operationPrefix)) {
    const raw = path.slice(operationPrefix.length).split("/");
    if (raw.length > 2 || !raw[0]) return respondWithError(404, "not_found", "No discovery operation with that id.");
    let operationId = raw[0]!;
    try { operationId = decodeURIComponent(operationId); } catch {
      return respondWithError(404, "not_found", "No discovery operation with that id.");
    }
    const action = raw.length === 1 ? "status" : raw[1] === "results" ? "results" : raw[1] === "stop" ? "stop" : null;
    if (!action) return respondWithError(404, "not_found", "No discovery operation with that action.");
    return handleDiscoveryOperation(request, url, env, operationId, action);
  }
  if (path === "/api/v1/search") return handleSearch(request, url, env);
  if (path === "/api/v1/changes") return handleChanges(request, url, env);
  if (path === "/api/v1/coverage") return handleCoverage(request, url, env);
  if (path === "/llms.txt") return handleLlms(request, url);
  if (path.startsWith("/api/v1/jobs/")) {
    const raw = path.slice("/api/v1/jobs/".length);
    let jobId = raw;
    try {
      jobId = decodeURIComponent(raw);
    } catch {
      return respondWithError(404, "not_found", "No job with that id.");
    }
    if (!jobId || jobId.includes("/")) {
      return respondWithError(404, "not_found", "No job with that id.");
    }
    return handleJobDetail(request, url, env, jobId);
  }
  return respondWithError(404, "not_found", "No such endpoint.");
};

export default { fetch: handler };
