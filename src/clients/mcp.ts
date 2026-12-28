import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { callApi, type ClientFetch } from "./http";

const DEFAULT_BASE = "https://general-jobs-index.lpbangun.workers.dev";
const SEARCH_FIELDS = [
  "q", "limit", "cursor", "role_family", "sector", "remote_status",
  "employment_type", "provider", "board_id", "status", "new_since", "location", "fields", "freshness", "us_eligibility",
] as const;
const SEARCH_PROPERTIES = Object.fromEntries(SEARCH_FIELDS.map((field) => [field, field === "freshness" ? { type: "string", enum: ["first", "only"] } : field === "us_eligibility" ? { type: "string", enum: ["confirmed", "unknown"] } : { type: field === "limit" ? "integer" : "string" }]));

export const MCP_TOOLS = [
  { name: "search_jobs", description: "Search indexed job rows with the HTTP API's explicit filters. status=open/closed/all is lifecycle state, not freshness; freshness=first ranks current verified-open ahead of stale across all matches; freshness=only excludes stale. Explicit modes return measurement annotations; default ordering is unchanged. us_eligibility=confirmed with freshness=only selects positively US-eligible current matches; unknown retrieves held rows, not confirmed US matches.", inputSchema: { type: "object", properties: SEARCH_PROPERTIES, additionalProperties: false } },
  { name: "get_job_details", description: "Read one indexed job by stable job_id; fields=full includes description only when the board's rights allow it.", inputSchema: { type: "object", properties: { job_id: { type: "string" }, fields: { type: "string", enum: ["full"] } }, required: ["job_id"], additionalProperties: false } },
  { name: "read_changes", description: "Read the indexed-job change feed using the HTTP API's cursor or after checkpoint.", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string" }, after: { type: "string" } }, additionalProperties: false } },
  { name: "read_coverage", description: "Read measured open/fresh/stale/closed, confirmed/unknown US row counts, launch/net-new and evidence-based employer-size counts. Row counts do not establish permission or cross-board deduped acceptance.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "request_discovery", description: "Create a bounded asynchronous operation using reviewed source identifiers. The caller maps natural language to criteria; live discovery may return a policy refusal.", inputSchema: { type: "object", properties: { criteria: { type: "object", additionalProperties: { type: "string" } }, sources: { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } }, max_operations: { type: "integer", minimum: 1, maximum: 3 }, idempotency_key: { type: "string", maxLength: 160 } }, required: ["criteria", "sources"], additionalProperties: false } },
  { name: "get_discovery_status", description: "Read operation progress. This never starts upstream work.", inputSchema: { type: "object", properties: { operation_id: { type: "string" } }, required: ["operation_id"], additionalProperties: false } },
  { name: "get_discovery_results", description: "Read the stored operation results and refusals.", inputSchema: { type: "object", properties: { operation_id: { type: "string" } }, required: ["operation_id"], additionalProperties: false } },
  { name: "stop_discovery", description: "Request a durable stop for queued/running discovery work.", inputSchema: { type: "object", properties: { operation_id: { type: "string" } }, required: ["operation_id"], additionalProperties: false } },
] as const;

type JsonRecord = Record<string, unknown>;
type McpRequest = { jsonrpc: "2.0"; id?: string | number; method: string; params?: JsonRecord };
type McpReply = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

function keysOnly(value: JsonRecord, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

async function callTool(
  name: string,
  args: JsonRecord,
  baseUrl: string,
  dependencies: { fetchImpl?: ClientFetch } = {},
): Promise<unknown> {
  if (name === "search_jobs") {
    if (!keysOnly(args, SEARCH_FIELDS)) throw new Error("search_jobs received an unsupported filter.");
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(args)) {
      if (typeof value !== "string" && !(key === "limit" && typeof value === "number")) throw new Error(`search_jobs.${key} has the wrong type.`);
      query.set(key, String(value));
    }
    const response = await callApi(baseUrl, `/api/v1/search${query.size ? `?${query}` : ""}`, {}, dependencies);
    return response.data;
  }
  if (name === "get_job_details") {
    if (!keysOnly(args, ["job_id", "fields"]) || typeof args.job_id !== "string" || !args.job_id) {
      throw new Error("get_job_details requires a job_id and no unsupported arguments.");
    }
    if (args.fields !== undefined && args.fields !== "full") throw new Error("fields accepts only full.");
    const query = args.fields === "full" ? "?fields=full" : "";
    return (await callApi(baseUrl, `/api/v1/jobs/${encodeURIComponent(args.job_id)}${query}`, {}, dependencies)).data;
  }
  if (name === "read_changes") {
    if (!keysOnly(args, ["limit", "cursor", "after"])) throw new Error("read_changes received an unsupported argument.");
    if (args.cursor !== undefined && typeof args.cursor !== "string") throw new Error("cursor must be a string.");
    if (args.after !== undefined && typeof args.after !== "string") throw new Error("after must be a string.");
    if (args.cursor !== undefined && args.after !== undefined) throw new Error("Pass cursor or after, not both.");
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 100)) {
      throw new Error("limit must be between 1 and 100.");
    }
    const query = new URLSearchParams();
    for (const field of ["limit", "cursor", "after"] as const) {
      const value = args[field];
      if (value !== undefined) query.set(field, String(value));
    }
    return (await callApi(baseUrl, `/api/v1/changes${query.size ? `?${query}` : ""}`, {}, dependencies)).data;
  }
  if (name === "read_coverage") {
    if (Object.keys(args).length) throw new Error("read_coverage accepts no arguments.");
    return (await callApi(baseUrl, "/api/v1/coverage", {}, dependencies)).data;
  }
  if (name === "request_discovery") {
    if (!keysOnly(args, ["criteria", "sources", "max_operations", "idempotency_key"])) throw new Error("request_discovery received an unsupported argument.");
    if (!args.criteria || typeof args.criteria !== "object" || Array.isArray(args.criteria)) throw new Error("criteria must be an object.");
    if (!Array.isArray(args.sources) || !args.sources.every((source) => typeof source === "string")) throw new Error("sources must be source identifiers.");
    const maxOperations = Number(args.max_operations ?? (args.sources as string[]).length);
    if (!Number.isInteger(maxOperations) || maxOperations < 1 || maxOperations > 3) throw new Error("max_operations must be 1..3.");
    const headers = new Headers({ "content-type": "application/json" });
    if (args.idempotency_key !== undefined) {
      if (typeof args.idempotency_key !== "string") throw new Error("idempotency_key must be a string.");
      headers.set("idempotency-key", args.idempotency_key);
    }
    const response = await callApi(baseUrl, "/api/v1/discovery/requests", {
      method: "POST", headers,
      body: JSON.stringify({ criteria: args.criteria, sources: args.sources, max_operations: maxOperations }),
    }, dependencies);
    return response.data;
  }
  if (["get_discovery_status", "get_discovery_results", "stop_discovery"].includes(name)) {
    if (!keysOnly(args, ["operation_id"]) || typeof args.operation_id !== "string") throw new Error("An operation_id is required and no extra fields are supported.");
    const action = name === "get_discovery_status" ? "" : name === "get_discovery_results" ? "/results" : "/stop";
    const response = await callApi(baseUrl, `/api/v1/discovery/requests/${encodeURIComponent(args.operation_id)}${action}`, name === "stop_discovery" ? { method: "POST" } : {}, dependencies);
    return response.data;
  }
  throw new Error(`Unknown tool ${name}.`);
}

export async function handleMcpMessage(
  message: unknown,
  options: { baseUrl?: string; fetchImpl?: ClientFetch } = {},
): Promise<McpReply | null> {
  const candidate = message && typeof message === "object" && !Array.isArray(message)
    ? message as Record<string, unknown> : null;
  const rawId = candidate?.id;
  const id = typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId)) ? rawId : null;
  const invalid = (): McpReply => ({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid JSON-RPC request." } });
  const baseUrl = options.baseUrl ?? DEFAULT_BASE;
  try {
    if (!candidate || (rawId !== undefined && id === null) || candidate.jsonrpc !== "2.0" || typeof candidate.method !== "string" ||
        (candidate.params !== undefined && (!candidate.params || typeof candidate.params !== "object" || Array.isArray(candidate.params)))) {
      return invalid();
    }
    const request = candidate as unknown as McpRequest;
    if (request.method.startsWith("notifications/")) return null;
    if (request.method === "initialize") {
      return { jsonrpc: "2.0", id, result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "general-jobs-index", version: "0.1.0" },
      } };
    }
    if (request.method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (request.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    if (request.method === "tools/call") {
      const params = request.params ?? {};
      if (!keysOnly(params, ["name", "arguments"]) || typeof params.name !== "string") throw new Error("tools/call requires a tool name and supported arguments.");
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("tool arguments must be an object.");
      const value = await callTool(params.name, args as JsonRecord, baseUrl, options);
      return { jsonrpc: "2.0", id, result: {
        content: [{ type: "text", text: JSON.stringify(value) }],
        structuredContent: value,
        isError: false,
      } };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${request.method}` } };
  } catch (error) {
    return { jsonrpc: "2.0", id, result: {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    } };
  }
}

export async function runMcpStdio(
  options: { baseUrl?: string; fetchImpl?: ClientFetch; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try { message = JSON.parse(line) as unknown; } catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } })}\n`);
      continue;
    }
    const reply = await handleMcpMessage(message, options);
    if (reply) output.write(`${JSON.stringify(reply)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let baseUrl = DEFAULT_BASE;
  const argv = process.argv.slice(2);
  if (argv[0] === "--") argv.shift();
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--base-url" || !argv[index + 1]) {
      process.stderr.write(`Unknown MCP option ${argv[index]}.\n`);
      process.exit(2);
    }
    baseUrl = argv[index + 1]!;
    index += 1;
  }
  runMcpStdio({ baseUrl }).catch((error: unknown) => {
    process.stderr.write(`MCP client stopped: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
