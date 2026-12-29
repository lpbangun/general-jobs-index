// The MCP endpoint, through the Worker's fetch over the fixture index. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { TOOLS } from "../src/router/input.ts";
import worker, { type Env } from "../src/router/worker.ts";

const NOW = "2026-12-29T08:00:00Z"; // the fixture's build time

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ASSETS: {
      async fetch(url) {
        try {
          return new Response(new Uint8Array(readFileSync(new URL(`./fixtures/router/index${new URL(url).pathname}`, import.meta.url))));
        } catch {
          return new Response("not found", { status: 404 });
        }
      },
    },
    HOSTS: { limit: async () => ({ success: true }) },
    LEVER: { limit: async () => ({ success: true }) },
    CALLERS: { limit: async () => ({ success: true }) },
    ROUTER_FIXED_NOW: NOW,
    ...overrides,
  };
}

const post = (body: string, headers: Record<string, string> = {}, env = makeEnv()) =>
  worker.fetch(new Request("https://router.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body,
  }), env);

async function rpc(method: string, params?: object, env = makeEnv()): Promise<any> {
  const response = await post(JSON.stringify({ jsonrpc: "2.0", id: 7, method, ...(params && { params }) }), {}, env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  const body = await response.json() as any;
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, 7);
  return body;
}

const callTool = async (name: string, args: unknown, env = makeEnv()): Promise<any> =>
  (await rpc("tools/call", { name, arguments: args }, env)).result;

test("initialize echoes a known protocol version and offers the newest for an unknown one", async () => {
  for (const [asked, given] of [
    ["2025-03-26", "2025-03-26"], ["2025-06-18", "2025-06-18"], ["2025-11-25", "2025-11-25"],
    ["2024-11-05", "2025-11-25"], ["2099-01-01", "2025-11-25"],
  ]) {
    const { result } = await rpc("initialize", { protocolVersion: asked, capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(result.protocolVersion, given);
    assert.deepEqual(result.capabilities, { tools: {} });
    assert.equal(result.serverInfo.name, "us-jobs-router");
  }
  assert.equal((await rpc("initialize", {})).error.code, -32602);
});

test("notifications and responses are accepted with 202 and no body", async () => {
  for (const message of [
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
    { jsonrpc: "2.0", method: "tools/call", params: { name: "search_jobs" } },
    { jsonrpc: "2.0", id: 1, result: {} },
  ]) {
    const response = await post(JSON.stringify(message));
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "");
  }
});

test("ping and tools/list", async () => {
  assert.deepEqual((await rpc("ping")).result, {});
  const { tools } = (await rpc("tools/list")).result;
  assert.deepEqual(tools, TOOLS);
  assert.deepEqual(tools.map((tool: any) => tool.name), ["search_jobs", "find_employers", "check_jobs", "search_recipes", "related_titles"]);
});

test("protocol errors have the JSON-RPC codes", async () => {
  for (const [body, status, code] of [
    ["{not json", 400, -32700],
    ["", 400, -32700],
    ["5", 400, -32600],
    ['{"id":1,"method":"ping"}', 400, -32600],
    ['{"jsonrpc":"2.0","id":1}', 400, -32600],
    ['{"jsonrpc":"2.0","id":null,"method":"ping"}', 400, -32600],
    ['{"jsonrpc":"2.0","id":1,"method":"resources/list"}', 200, -32601],
    ['{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"apply_to_job"}}', 200, -32602],
    ['{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}', 200, -32602],
    ['{"jsonrpc":"2.0","id":1,"method":"tools/call","params":[]}', 200, -32602],
  ] as const) {
    const response = await post(body);
    assert.equal(response.status, status, body);
    const reply = await response.json() as any;
    assert.equal(reply.error.code, code, body);
    assert.equal(reply.result, undefined);
  }
});

test("a batch is refused whole, under every protocol version", async () => {
  const batch = JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]);
  for (const version of ["2025-03-26", "2025-11-25"]) {
    const response = await post(batch, { "mcp-protocol-version": version });
    assert.equal(response.status, 400);
    const reply = await response.json() as any;
    assert.equal(reply.error.code, -32600);
    assert.match(reply.error.message, /Batches are not accepted/);
  }
});

test("headers: protocol version, Accept, Origin and method", async () => {
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  assert.equal((await post(ping, { "mcp-protocol-version": "2025-06-18" })).status, 200);
  assert.equal((await post(ping, { "mcp-protocol-version": "1999-01-01" })).status, 400);
  assert.equal((await post(ping, { accept: "text/html" })).status, 406);
  assert.equal((await post(ping, { accept: "*/*" })).status, 200);

  // Public and without credentials, so any web page may call it.
  const browser = await post(ping, { origin: "https://example.org" });
  assert.equal(browser.status, 200);
  assert.equal(browser.headers.get("access-control-allow-origin"), "*");
  assert.equal(browser.headers.get("cache-control"), "no-store");

  for (const method of ["GET", "DELETE"]) {
    const response = await worker.fetch(new Request("https://router.test/mcp", { method }), makeEnv());
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST, OPTIONS");
  }
  const preflight = await worker.fetch(new Request("https://router.test/mcp", { method: "OPTIONS" }), makeEnv());
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers")!, /mcp-protocol-version/);
});

test("a tool result carries the same object as structured content and as text", async () => {
  const result = await callTool("related_titles", { titles: ["forklift operator"] });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.titles, [{ title: "forklift operator", related: ["Truck Driver"] }]);
  assert.equal(result.structuredContent.index_built_at, NOW);
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
});

test("each of the router's errors is a tool result with isError", async () => {
  const many = ["alpha bravo charlie delta echo foxtrot golf hotel", "india juliet kilo lima mike november oscar papa",
    "quebec romeo sierra tango uniform victor whiskey xray"];
  for (const [name, args, code, env] of [
    ["search_jobs", { titles: ["nurse"] }, "bad_input", makeEnv()],
    ["search_jobs", undefined, "bad_input", makeEnv()],
    ["search_jobs", { titles: many, states: ["CA", "OH", "TX"] }, "split_request", makeEnv()],
    ["search_jobs", { titles: ["nurse"], states: ["CA"], cursor: "20200101T000000-000000000000.0.1" }, "index_changed", makeEnv()],
    ["search_jobs", { titles: ["nurse"], states: ["CA"] }, "unavailable",
      makeEnv({ ASSETS: { fetch: async () => new Response("no", { status: 404 }) } })],
  ] as const) {
    const result = await callTool(name, args, env);
    assert.equal(result.isError, true, code);
    assert.deepEqual(Object.keys(result.structuredContent), ["error"]);
    assert.deepEqual(Object.keys(result.structuredContent.error), ["code", "message", "next_step"]);
    assert.equal(result.structuredContent.error.code, code);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
});

test("an unexpected failure is unavailable and says nothing of its cause", async () => {
  const result = await callTool("search_jobs", { titles: ["nurse"], states: ["CA"] }, makeEnv({ ROUTER_FIXED_NOW: "soon" }));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, "unavailable");
  assert.doesNotMatch(result.content[0].text, /ROUTER|soon|Error|\.ts/);
});
