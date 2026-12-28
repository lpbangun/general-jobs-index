import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { test } from "node:test";
import { runCli } from "../src/clients/cli";
import { handleMcpMessage, MCP_TOOLS, runMcpStdio } from "../src/clients/mcp";
import type { ClientFetch } from "../src/clients/http";

function fakeFetch(calls: Array<{ url: string; method: string; headers: Headers; body: string }>): ClientFetch {
  return async (input, init = {}) => {
    calls.push({
      url: String(input),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: String(init.body ?? ""),
    });
    return new Response(JSON.stringify({
      data: [{ id: "job-1", title: "Backend Engineer" }],
      page: { next_cursor: "v2.jobs.1", total: 1, generated_at: "2026-09-30T12:00:00.000Z" },
      schema_version: "gji.v1",
    }), { status: init.method === "POST" ? 202 : 200, headers: { "content-type": "application/json" } });
  };
}

test("CLI search keeps the complete HTTP envelope and rejects unknown filters before sending", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  let output = "";
  let error = "";
  const result = await runCli(["search", "--q", "backend engineer", "--limit", "5", "--base-url", "https://api.example"], {
    fetchImpl: fakeFetch(calls),
    writeOut: (value) => { output += value; },
    writeError: (value) => { error += value; },
  });
  assert.equal(result, 0);
  assert.equal(calls[0]?.url, "https://api.example/api/v1/search?q=backend+engineer&limit=5");
  assert.equal(JSON.parse(output).page.next_cursor, "v2.jobs.1");
  assert.equal(error, "");
  const invalid = await runCli(["search", "--ignore-sector", "small"], {
    fetchImpl: fakeFetch(calls),
    writeOut: () => undefined,
    writeError: (value) => { error += value; },
  });
  assert.equal(invalid, 1);
  assert.equal(calls.length, 1);
});

test("MCP tools call the same HTTP search and coverage routes and retain cursor metadata", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const message = await handleMcpMessage({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "search_jobs", arguments: { q: "backend engineer", limit: 5 } },
  }, { baseUrl: "https://api.example", fetchImpl: fakeFetch(calls) });
  assert.equal(calls[0]?.url, "https://api.example/api/v1/search?q=backend+engineer&limit=5");
  const result = message?.result as { structuredContent: { page: { next_cursor: string } }; isError: boolean };
  assert.equal(result.structuredContent.page.next_cursor, "v2.jobs.1");
  assert.equal(result.isError, false);
  const coverage = await handleMcpMessage({
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_coverage", arguments: {} },
  }, { baseUrl: "https://api.example", fetchImpl: fakeFetch(calls) });
  assert.equal(calls[1]?.url, "https://api.example/api/v1/coverage");
  assert.ok(coverage?.result);
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "request_discovery"));
});

test("CLI and MCP discovery calls share strict request route and idempotency header", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const cli = await runCli([
    "request", "--criteria-json", "{\"sector\":\"Healthcare\",\"status\":\"open\"}",
    "--source", "remoteok-api", "--idempotency-key", "same-op", "--base-url", "https://api.example",
  ], { fetchImpl: fakeFetch(calls), writeOut: () => undefined, writeError: (value) => { throw new Error(value); } });
  assert.equal(cli, 0);
  const mcp = await handleMcpMessage({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "request_discovery", arguments: {
      criteria: { sector: "Healthcare", status: "open" },
      sources: ["remoteok-api"], max_operations: 1, idempotency_key: "same-op",
    } },
  }, { baseUrl: "https://api.example", fetchImpl: fakeFetch(calls) });
  assert.equal(calls[0]?.url, "https://api.example/api/v1/discovery/requests");
  assert.equal(calls[1]?.url, calls[0]?.url);
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[1]?.method, "POST");
  assert.equal(calls[0]?.headers.get("idempotency-key"), "same-op");
  assert.equal(calls[1]?.headers.get("idempotency-key"), "same-op");
  assert.deepEqual(JSON.parse(calls[0]!.body), JSON.parse(calls[1]!.body));
  assert.equal(mcp?.result && (mcp.result as { isError: boolean }).isError, false);
});

test("CLI job-details and changes wrappers use the documented HTTP routes", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const job = await runCli(["--", "job", "--id", "job-1", "--fields", "full", "--base-url", "https://api.example"], {
    fetchImpl: fakeFetch(calls), writeOut: () => undefined, writeError: (value) => { throw new Error(value); },
  });
  const changes = await runCli(["changes", "--limit", "10", "--after", "2026-09-30T12:00:00.000Z", "--base-url", "https://api.example"], {
    fetchImpl: fakeFetch(calls), writeOut: () => undefined, writeError: (value) => { throw new Error(value); },
  });
  assert.equal(job, 0);
  assert.equal(changes, 0);
  assert.equal(calls[0]?.url, "https://api.example/api/v1/jobs/job-1?fields=full");
  assert.equal(calls[1]?.url, "https://api.example/api/v1/changes?limit=10&after=2026-09-30T12%3A00%3A00.000Z");
  let help = "";
  assert.equal(await runCli(["--", "--help"], { writeOut: (value) => { help += value; } }), 0);
  assert.match(help, /job --id/);
  assert.match(help, /current verified-open is measured separately/);
});

test("MCP job-details and change-feed tools mirror the HTTP routes", async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const job = await handleMcpMessage({ jsonrpc: "2.0", id: 10, method: "tools/call", params: {
    name: "get_job_details", arguments: { job_id: "job-1", fields: "full" },
  } }, { baseUrl: "https://api.example", fetchImpl: fakeFetch(calls) });
  const changes = await handleMcpMessage({ jsonrpc: "2.0", id: 11, method: "tools/call", params: {
    name: "read_changes", arguments: { limit: 10, cursor: "v1.dGVzdA" },
  } }, { baseUrl: "https://api.example", fetchImpl: fakeFetch(calls) });
  assert.equal(calls[0]?.url, "https://api.example/api/v1/jobs/job-1?fields=full");
  assert.equal(calls[1]?.url, "https://api.example/api/v1/changes?limit=10&cursor=v1.dGVzdA");
  assert.equal((job?.result as { isError: boolean }).isError, false);
  assert.equal((changes?.result as { isError: boolean }).isError, false);
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "get_job_details"));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === "read_changes"));
});

test("malformed JSON-RPC null returns -32600 and stdio remains usable for the following ping", async () => {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
  await runMcpStdio({ input: Readable.from([`null
{"jsonrpc":"2.0","id":1,"method":"ping"}
`]), output });
  const replies = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal((replies[0]?.error as { code: number }).code, -32600);
  assert.deepEqual(replies[1]?.result, {});
});

test("MCP rejects unknown methods, bad tool arguments and unsafe base URLs without network fallback", async () => {
  let fetches = 0;
  const fetchImpl: ClientFetch = async () => { fetches += 1; return new Response("{}", { status: 200 }); };
  const invalid = await handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {
    name: "search_jobs", arguments: { sector: "Healthcare", employer_size: "small" },
  } }, { baseUrl: "https://api.example", fetchImpl });
  assert.equal((invalid?.result as { isError: boolean }).isError, true);
  const base = await handleMcpMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {
    name: "read_coverage", arguments: {},
  } }, { baseUrl: "http://169.254.169.254", fetchImpl });
  assert.equal((base?.result as { isError: boolean }).isError, true);
  assert.equal(fetches, 0);
});
