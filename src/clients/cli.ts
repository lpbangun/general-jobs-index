import { pathToFileURL } from "node:url";
import { callApi, type ApiResponse, type ClientFetch } from "./http";

const DEFAULT_BASE = "https://general-jobs-index.lpbangun.workers.dev";
const SEARCH_FIELDS = new Set([
  "q", "limit", "cursor", "role_family", "sector", "remote_status",
  "employment_type", "provider", "board_id", "status", "new_since", "location", "fields", "freshness", "us_eligibility",
]);

const USAGE = `general-jobs-index thin HTTP client

  pnpm gji -- search [--q <text>] [--limit <1..100>] [--sector <value>] [--provider <value>] [--freshness first|only] [--us_eligibility confirmed|unknown]
  pnpm gji -- job --id <job-id> [--fields full]
  pnpm gji -- changes [--limit <1..100>] [--cursor <cursor> | --after <ISO-8601>]
  pnpm gji -- coverage
  pnpm gji -- request --criteria-json <json> --source <id[,id]> [--max-operations <1..3>] [--idempotency-key <key>]
  pnpm gji -- status --operation-id <uuid>
  pnpm gji -- results --operation-id <uuid>
  pnpm gji -- stop --operation-id <uuid>

  --base-url <https-origin> defaults to ${DEFAULT_BASE}.
Search accepts the HTTP API's explicit facets. status=open/closed/all is lifecycle state, not freshness; current verified-open is measured separately in coverage and result annotations. Use --freshness first to rank fresh ahead of stale across all matches, or --freshness only for currently verified-open. Explicit modes return measurement annotations; default ordering is unchanged. Use --us_eligibility confirmed with --freshness only for positively US-eligible current matches; unknown keeps held rows separate and uncounted as confirmed.
Natural language is mapped by the caller; unknown request criteria are refused by the API.`;

type Parsed = { command: string; baseUrl: string; values: Map<string, string> };

function parseArgs(argv: string[]): Parsed {
  const command = argv[0];
  if (!command || command === "--help" || command === "-h") return { command: "help", baseUrl: DEFAULT_BASE, values: new Map() };
  const values = new Map<string, string>();
  let baseUrl = DEFAULT_BASE;
  let seenBaseUrl = false;
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith("--")) throw new Error(`Unexpected argument ${flag}.`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    index += 1;
    if (flag === "--base-url") {
      if (seenBaseUrl) throw new Error("Repeated argument --base-url.");
      seenBaseUrl = true;
      baseUrl = value;
    } else {
      if (values.has(flag)) throw new Error(`Repeated argument ${flag}.`);
      values.set(flag, value);
    }
  }
  return { command, baseUrl, values };
}

async function send(
  parsed: Parsed,
  dependencies: { fetchImpl?: ClientFetch } = {},
): Promise<ApiResponse> {
  const { command, values, baseUrl } = parsed;
  if (command === "job") {
    if ([...values.keys()].some((key) => !["--id", "--fields"].includes(key))) throw new Error("job received an unsupported option.");
    const id = values.get("--id");
    if (!id) throw new Error("job requires --id.");
    const fields = values.get("--fields");
    if (fields !== undefined && fields !== "full") throw new Error("--fields accepts only full.");
    const query = fields ? "?fields=full" : "";
    return callApi(baseUrl, `/api/v1/jobs/${encodeURIComponent(id)}${query}`, {}, dependencies);
  }
  if (command === "changes") {
    if ([...values.keys()].some((key) => !["--limit", "--cursor", "--after"].includes(key))) {
      throw new Error("changes received an unsupported option.");
    }
    if (values.has("--cursor") && values.has("--after")) throw new Error("changes accepts --cursor or --after, not both.");
    const query = new URLSearchParams();
    for (const [flag, value] of values) query.set(flag.slice(2), value);
    return callApi(baseUrl, `/api/v1/changes${query.size ? `?${query}` : ""}`, {}, dependencies);
  }
  if (command === "coverage") {
    if (values.size) throw new Error("coverage accepts no parameters.");
    return callApi(baseUrl, "/api/v1/coverage", {}, dependencies);
  }
  if (command === "search") {
    const query = new URLSearchParams();
    for (const [flag, value] of values) {
      const name = flag.slice(2);
      if (!SEARCH_FIELDS.has(name)) throw new Error(`Unsupported search option ${flag}.`);
      query.set(name, value);
    }
    return callApi(baseUrl, `/api/v1/search${query.size ? `?${query}` : ""}`, {}, dependencies);
  }
  if (command === "request") {
    if ([...values.keys()].some((key) => !["--criteria-json", "--source", "--max-operations", "--idempotency-key"].includes(key))) {
      throw new Error("request received an unsupported option.");
    }
    const criteriaRaw = values.get("--criteria-json");
    if (!criteriaRaw) throw new Error("request requires --criteria-json.");
    const sources = values.get("--source")?.split(",").map((part) => part.trim()).filter(Boolean);
    if (!sources?.length) throw new Error("request requires --source.");
    const maxOperations = Number(values.get("--max-operations") ?? sources.length);
    if (!Number.isInteger(maxOperations) || maxOperations < 1 || maxOperations > 3) throw new Error("--max-operations must be 1..3.");
    const criteria = JSON.parse(criteriaRaw) as unknown;
    const idempotencyKey = values.get("--idempotency-key");
    const headers = new Headers({ "content-type": "application/json" });
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
    return callApi(baseUrl, "/api/v1/discovery/requests", {
      method: "POST", headers,
      body: JSON.stringify({ criteria, sources, max_operations: maxOperations }),
    }, dependencies);
  }
  if (["status", "results", "stop"].includes(command)) {
    const operationId = values.get("--operation-id");
    if (!operationId) throw new Error(`${command} requires --operation-id.`);
    if (values.size !== 1) throw new Error(`${command} accepts only --operation-id.`);
    const action = command === "status" ? "" : command;
    const path = `/api/v1/discovery/requests/${encodeURIComponent(operationId)}${action ? `/${action}` : ""}`;
    return callApi(baseUrl, path, command === "stop" ? { method: "POST" } : {}, dependencies);
  }
  throw new Error(`Unknown command ${command}.`);
}

export async function runCli(
  argv: string[],
  dependencies: { fetchImpl?: ClientFetch; writeOut?: (value: string) => void; writeError?: (value: string) => void } = {},
): Promise<number> {
  const writeOut = dependencies.writeOut ?? ((value) => process.stdout.write(value));
  const writeError = dependencies.writeError ?? ((value) => process.stderr.write(value));
  try {
    const args = argv[0] === "--" ? argv.slice(1) : argv;
    const parsed = parseArgs(args);
    if (parsed.command === "help") {
      writeOut(`${USAGE}\n`);
      return 0;
    }
    const response = await send(parsed, dependencies);
    writeOut(`${JSON.stringify(response.data, null, 2)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeError(`${message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
