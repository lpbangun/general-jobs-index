// The router's Worker (contract section 2): /mcp and the same five operations as JSON links.
// The index is static files of the same deployment. Nothing about a query or a caller is logged or stored.
import { checkJobs, createCache, sleep, type CheckCache } from "./check.ts";
import { findEmployers } from "./employers.ts";
import { common, loadMeta, type Context } from "./index-reader.ts";
import { MAX_BODY_BYTES, parseInput, type Inputs, type ToolName } from "./input.ts";
import { INVALID_REQUEST, PROTOCOL_VERSIONS, errorBody, handleMcp, rpcError } from "./mcp.ts";
import { buildRecipes } from "./recipes.ts";
import { searchJobs } from "./search.ts";
import { relatedTitles } from "./titles.ts";
import { RouterError, type AssetReader, type CheckResult, type Clock, type ErrorCode, type Limiter } from "./types.ts";
import { warmUp } from "./warm.ts";

// Once per isolate, before any request, so that it counts as start-up time.
await warmUp();

export interface Env {
  ASSETS: { fetch(url: string): Promise<Response> };
  HOSTS: Limiter;
  LEVER: Limiter;
  CALLERS: Limiter;
  /** An ISO time. Only the local development server is ever given it, for tests and benchmarks. */
  ROUTER_FIXED_NOW?: string;
}

const ROUTES: Record<string, ToolName> = {
  "/search": "search_jobs",
  "/employers": "find_employers",
  "/recipes": "search_recipes",
  "/titles": "related_titles",
  "/check": "check_jobs",
};

const STATUS: Record<ErrorCode, number> = { bad_input: 400, split_request: 422, index_changed: 409, unavailable: 503 };

// One per isolate: the meta.json cache belongs to the reader, and the live-check cache holds what was last seen.
const isolates = new WeakMap<Env, { assets: AssetReader; cache?: CheckCache }>();

function isolate(env: Env) {
  let kept = isolates.get(env);
  if (!kept) {
    const assets: AssetReader = {
      async read(path) {
        const response = await env.ASSETS.fetch(`https://assets.local/${path}`);
        if (response.ok) return response.arrayBuffer();
        await response.body?.cancel();
        return null;
      },
    };
    isolates.set(env, (kept = { assets }));
  }
  return kept;
}

/** Real passing time, which the live check paces itself by. */
const timer: Clock = { now: () => Date.now() };

/** What time it is for judging dates, which a local run may hold still. */
function clockOf(env: Env): Clock {
  if (!env.ROUTER_FIXED_NOW) return timer;
  const fixed = Date.parse(env.ROUTER_FIXED_NOW);
  if (Number.isNaN(fixed)) throw new Error("ROUTER_FIXED_NOW is not a time");
  return { now: () => fixed };
}

function checkNextStep(results: CheckResult["results"]): string {
  const unknown = results.filter((result) => result.status === "unknown");
  if (unknown.some((result) => /again/.test(result.reason))) {
    return "Send the links whose reason says to try again in another check_jobs call, later if it says so, and do not show them as open before that.";
  }
  if (unknown.length > 0) return "Open each unknown link yourself before showing it as open, and drop the closed jobs.";
  if (results.some((result) => result.status === "open")) {
    return "Read each open job's text for the person's must-haves, then show the ones that fit.";
  }
  return "All of these are closed: drop them and check other jobs from search_jobs.";
}

async function run(name: ToolName, args: unknown, env: Env, origin: string): Promise<object> {
  const input = parseInput(name, args);
  const clock = clockOf(env);
  const kept = isolate(env);
  const ctx: Context = { assets: kept.assets, clock };
  switch (name) {
    case "search_jobs":
      return searchJobs(input as Inputs["search_jobs"], ctx);
    case "find_employers":
      return findEmployers(input as Inputs["find_employers"], ctx);
    case "related_titles":
      return relatedTitles(input as Inputs["related_titles"], ctx);
    case "search_recipes": {
      const meta = await loadMeta(ctx);
      return {
        recipes: buildRecipes(input as Inputs["search_recipes"]),
        ...common(meta, clock, "Give the person these links to open: we have not checked what they show."),
      };
    }
    case "check_jobs": {
      // Read first, so that a broken index is reported before any outside request is made.
      const meta = await loadMeta(ctx);
      const results = await checkJobs((input as Inputs["check_jobs"]).urls, {
        fetch: (url, init) => fetch(url, init),
        clock,
        timer,
        sleep,
        hostLimiter: env.HOSTS,
        leverLimiter: env.LEVER,
        cache: (kept.cache ??= createCache(origin, timer)),
        userAgent: `us-jobs-router/1 (+${origin})`,
      });
      return { results, ...common(meta, clock, checkNextStep(results)) };
    }
  }
}

const HEADERS = { "access-control-allow-origin": "*", "cache-control": "no-store" };

function json(status: number, body: object | null, extra?: Record<string, string>): Response {
  const headers = { ...HEADERS, ...(body && { "content-type": "application/json; charset=utf-8" }), ...extra };
  return new Response(body && JSON.stringify(body), { status, headers });
}

/** A refusal made before any tool runs, shaped for the path it was sent to. */
function refusal(path: string, status: number, error: RouterError | unknown, extra?: Record<string, string>): Response {
  const body = errorBody(error);
  return json(status, path === "/mcp" ? rpcError(null, INVALID_REQUEST, body.message, body) : { error: body }, extra);
}

const badInput = (message: string, next_step: string) => new RouterError("bad_input", message, next_step);
const tooLarge = () => badInput(`The request is larger than ${MAX_BODY_BYTES / 1024} KB.`, "Send less in one call.");

/** The body as text, or null as soon as it passes the limit. */
async function readBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function mcp(request: Request, env: Env, origin: string): Promise<Response> {
  if (request.method !== "POST") {
    return refusal("/mcp", 405, badInput("/mcp takes POST only.", "Send each MCP message as a POST."), { allow: "POST, OPTIONS" });
  }
  const accept = request.headers.get("accept");
  if (accept && !/application\/json|application\/\*|\*\/\*/i.test(accept)) {
    return refusal("/mcp", 406, badInput("Replies are JSON only.", "Send Accept: application/json, text/event-stream."));
  }
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !PROTOCOL_VERSIONS.includes(version)) {
    return refusal("/mcp", 400, badInput("Unsupported MCP-Protocol-Version.", `Use one of ${PROTOCOL_VERSIONS.join(", ")}.`));
  }
  const text = await readBody(request);
  if (text === null) return refusal("/mcp", 413, tooLarge());
  const reply = await handleMcp(text, (name, args) => run(name, args, env, origin));
  return json(reply.status, reply.body);
}

async function link(url: URL, name: ToolName, env: Env): Promise<Response> {
  const q = url.searchParams.get("q");
  if (q === null || [...url.searchParams].length !== 1) {
    throw badInput(
      `${url.pathname} takes exactly one parameter, q.`,
      `Set q to the input of ${name} as URL-encoded JSON; /llms.txt shows examples.`,
    );
  }
  if (new TextEncoder().encode(q).length > MAX_BODY_BYTES) return refusal(url.pathname, 413, tooLarge());
  let args: unknown;
  try {
    args = JSON.parse(q);
  } catch {
    throw badInput("q is not JSON.", `Set q to the input of ${name} as URL-encoded JSON; /llms.txt shows examples.`);
  }
  return json(200, await run(name, args, env, url.origin));
}

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...HEADERS,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
        "access-control-max-age": "86400",
      },
    });
  }

  // The address is the limiter key and nothing else. Charged once, before any other work.
  const { success } = await env.CALLERS.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  if (!success) {
    const busy = new RouterError("unavailable", "Too many calls from this address.", "Wait a minute, then send the call again.");
    return refusal(path, 429, busy, { "retry-after": "60" });
  }

  if (path === "/mcp") return mcp(request, env, url.origin);
  if (!Object.hasOwn(ROUTES, path)) {
    return refusal(path, 404, badInput("There is nothing at this address.", "Read /llms.txt for the addresses."));
  }
  if (request.method !== "GET") {
    return refusal(path, 405, badInput(`${path} takes GET only.`, "Send the input in q with GET."), { allow: "GET, OPTIONS" });
  }
  return link(url, ROUTES[path]!, env);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      return await route(request, env, url);
    } catch (error) {
      return refusal(url.pathname, STATUS[errorBody(error).code], error);
    }
  },
};
