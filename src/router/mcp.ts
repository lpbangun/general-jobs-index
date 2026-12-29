// MCP over Streamable HTTP, written by hand: stateless, one JSON-RPC message per POST, JSON replies (contract section 2).
import { TOOLS, type ToolName } from "./input.ts";
import { RouterError } from "./types.ts";

/** Oldest first; the last is offered to a client that asks for a version we do not know. */
export const PROTOCOL_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"];

export type CallTool = (name: ToolName, args: unknown) => Promise<object>;

export interface Reply {
  status: number;
  /** Null for an accepted notification or response, which gets no body. */
  body: object | null;
}

const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;

const INSTRUCTIONS =
  "Finds recent US job postings. Start with search_jobs; use check_jobs on every job before showing it. " +
  "Send only job titles, places, job types and numbers of days, never anything that identifies the person.";

/** What a caller is told about a thrown value. Anything unexpected is `unavailable`, with nothing of its cause. */
export function errorBody(error: unknown): { code: RouterError["code"]; message: string; next_step: string } {
  const known = error instanceof RouterError ? error : new RouterError(
    "unavailable",
    "The service could not answer this call.",
    "Try again in a minute; if it still fails, use your own web tools and say the job index was unavailable.",
  );
  return { code: known.code, message: known.message, next_step: known.next_step };
}

export const rpcError = (id: string | number | null, code: number, message: string, data?: object) => ({
  jsonrpc: "2.0", id, error: { code, message, ...(data && { data }) },
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toolResult = (value: object, isError: boolean) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value,
  ...(isError && { isError }),
});

export async function handleMcp(text: string, call: CallTool): Promise<Reply> {
  const refuse = (status: number, code: number, message: string, id: string | number | null = null): Reply =>
    ({ status, body: rpcError(id, code, message) });

  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return refuse(400, PARSE_ERROR, "The body is not JSON.");
  }
  // A batch could hold many searches, and one request has room for the index reads of only one.
  if (Array.isArray(message)) return refuse(400, INVALID_REQUEST, "Batches are not accepted: send one message in each request.");
  if (!isObject(message) || message.jsonrpc !== "2.0") return refuse(400, INVALID_REQUEST, "Not a JSON-RPC 2.0 message.");

  const { id, method, params = {} } = message;
  if (method === undefined && ("result" in message || "error" in message)) return { status: 202, body: null };
  if (typeof method !== "string" || (id !== undefined && typeof id !== "string" && typeof id !== "number")) {
    return refuse(400, INVALID_REQUEST, "A request needs a method and a text or number id.");
  }
  if (id === undefined) return { status: 202, body: null };

  const answer = (result: object): Reply => ({ status: 200, body: { jsonrpc: "2.0", id, result } });
  const fail = (code: number, text: string) => refuse(200, code, text, id);
  if (!isObject(params)) return fail(INVALID_PARAMS, "params must be an object.");

  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      if (typeof asked !== "string") return fail(INVALID_PARAMS, "initialize needs protocolVersion.");
      return answer({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS.at(-1),
        capabilities: { tools: {} },
        serverInfo: { name: "us-jobs-router", version: "1" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return answer({});
    case "tools/list":
      return answer({ tools: TOOLS });
    case "tools/call": {
      const tool = TOOLS.find((one) => one.name === params.name);
      if (!tool) {
        return fail(INVALID_PARAMS, typeof params.name === "string"
          ? `Unknown tool: ${params.name.slice(0, 80)}` : "tools/call needs the tool's name.");
      }
      try {
        return answer(toolResult(await call(tool.name, params.arguments ?? {}), false));
      } catch (error) {
        return answer(toolResult({ error: errorBody(error) }, true));
      }
    }
    default:
      return fail(NO_METHOD, "Method not found.");
  }
}
