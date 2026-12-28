import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, type ServeFixture, type SearchPage } from "./helpers/serve";
import { runCli } from "../src/clients/cli";
import { handleMcpMessage, MCP_TOOLS } from "../src/clients/mcp";
import { installFetchThrower } from "./helpers/fetch-jail";
import { usEligibility } from "../src/serve/rows";

let fixture: ServeFixture;
const jail = installFetchThrower();
before(async () => {
  fixture = await createServeFixture();
  const [template] = await fixture.driver.query<Record<string, unknown>>(
    "SELECT jobs.* FROM jobs JOIN board_sources ON jobs.provider=board_sources.provider AND jobs.board_id=board_sources.board_id WHERE jobs.status='open' LIMIT 1",
  );
  assert.ok(template);
  await fixture.driver.run("UPDATE board_sources SET enabled=1,review_status='approved',discovery_status='active',last_successful_at='2026-09-20T11:00:00.000Z',last_attempted_at='2026-09-20T11:00:00.000Z',last_error=NULL WHERE provider=? AND board_id=?", [template.provider, template.board_id]);
  const columns = Object.keys(template);
  for (const [id, geography] of [["eligibilityprobe-us", "us_location"], ["eligibilityprobe-remote-us", "remote_us"], ["eligibilityprobe-unknown", "remote_unspecified_global"], ["eligibilityprobe-unknown-other", "remote_unspecified_global"]]) {
    const row = { ...template, id, external_id: id, title: `Eligibilityprobe ${id}`, geography_status: geography,
      canonical_url: `https://jobs.example.test/${id}`, apply_url: `https://jobs.example.test/${id}`,
      last_verified_at: "2026-09-20T11:00:00.000Z" };
    await fixture.driver.run(`INSERT INTO jobs (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`, columns.map(c => row[c as keyof typeof row]));
  }
});
after(async () => { await fixture?.dispose(); assert.equal(jail.calls.length, 0); jail.restore(); });

const path = "/api/v1/search?q=Eligibilityprobe&freshness=only";
test("positive-US qualification excludes unknown before pagination without deleting held rows", async () => {
  const unfiltered = (await fixture.call(path)).json<SearchPage>();
  assert.equal(unfiltered.page.total, 4);
  assert.equal(usEligibility("unrecognized"), "unknown", "future/unrecognized labels never imply positive eligibility");
  const confirmed = (await fixture.call(path + "&us_eligibility=confirmed&limit=1")).json<SearchPage>();
  assert.equal(confirmed.page.total, 2);
  assert.equal(confirmed.data.length, 1);
  assert.equal(confirmed.page.next_cursor, "v2.jobs.1");
  assert.equal(confirmed.data[0]?.us_eligibility, "confirmed");
  const next = (await fixture.call(path + "&us_eligibility=confirmed&limit=1&cursor=v2.jobs.1")).json<SearchPage>();
  assert.notEqual(next.data[0]?.id, confirmed.data[0]?.id);
  const unknown = (await fixture.call(path + "&us_eligibility=unknown")).json<SearchPage>();
  assert.equal(unknown.page.total, 2);
  assert.ok(unknown.data.every(row => row.us_eligibility === "unknown" && row.currently_verified_open === true));
  for (const row of unknown.data) {
    const detail = (await fixture.call(`/api/v1/jobs/${row.id}?fields=full`)).json<{ data: Record<string, unknown> }>();
    assert.equal(detail.data.us_eligibility, "unknown");
    assert.equal(detail.data.geography_status, row.geography_status);
  }
  assert.equal((await fixture.driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'eligibilityprobe-%'"))[0]?.n, 4);
});

test("coverage separates unknowns without changing the frozen freshness predicate; home discloses held eligibility", async () => {
  const response = await fixture.call("/api/v1/coverage");
  const data = response.json<{ data: { verified_open: { fresh: number; total: number }; us_eligibility: { basis: string; open_confirmed: number; open_unknown: number; fresh_confirmed: number; fresh_unknown: number } } }>().data;
  const counts = data.us_eligibility;
  assert.equal(counts.basis, "explicit_us_row_geography_v1");
  assert.equal(counts.open_confirmed + counts.open_unknown, data.verified_open.total);
  assert.equal(counts.fresh_confirmed + counts.fresh_unknown, data.verified_open.fresh);
  assert.ok(counts.fresh_confirmed >= 2); assert.ok(counts.fresh_unknown >= 2);
  const home = await fixture.call("/?q=Eligibilityprobe");
  assert.match(home.body, /US eligibility unknown — held, not a confirmed US match/);
  assert.match(home.body, /fresh rows with confirmed US eligibility/);
  assert.match(home.body, /fresh rows with unknown US eligibility — held, not qualifying/);
  const freshMatch = await fixture.call(path + "&us_eligibility=confirmed");
  assert.equal(freshMatch.headers.get("cache-control"), "no-store");
  const cached = await fixture.call(path + "&us_eligibility=confirmed", { headers: { "if-none-match": freshMatch.headers.get("etag")! } });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get("cache-control"), "no-store");
});

test("qualification input is strict and still composes with lifecycle and freshness expiry", async () => {
  for (const query of ["us_eligibility=all", "us_eligibility=", "us_eligibility=confirmed&us_eligibility=unknown"]) {
    assert.equal((await fixture.call("/api/v1/search?" + query)).status, 400);
  }
  assert.equal((await fixture.call(path + "&us_eligibility=confirmed&status=closed")).json<SearchPage>().page.total, 0);
  await fixture.driver.run("UPDATE jobs SET last_verified_at='2026-09-20T08:00:00.000Z' WHERE id='eligibilityprobe-us'");
  try {
    assert.equal((await fixture.call(path + "&us_eligibility=confirmed")).json<SearchPage>().page.total, 1);
    assert.equal((await fixture.call("/api/v1/search?q=Eligibilityprobe&us_eligibility=confirmed")).json<SearchPage>().page.total, 2);
  } finally { await fixture.driver.run("UPDATE jobs SET last_verified_at='2026-09-20T11:00:00.000Z' WHERE id='eligibilityprobe-us'"); }
});

test("HTTP, CLI and MCP share positive-US and held-row filtering with no client policy", async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const result = await fixture.call(url.pathname + url.search);
    return new Response(result.body, { status: result.status, headers: result.headers });
  };
  for (const state of ["confirmed", "unknown"]) {
    let out = "";
    assert.equal(await runCli(["search", "--q", "Eligibilityprobe", "--freshness", "only", "--us_eligibility", state, "--base-url", "https://api.example"], { fetchImpl, writeOut: value => { out += value; }, writeError: value => { throw new Error(value); } }), 0);
    const mcp = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_jobs", arguments: { q: "Eligibilityprobe", freshness: "only", us_eligibility: state } } }, { baseUrl: "https://api.example", fetchImpl });
    const result = mcp?.result as { structuredContent: SearchPage; isError: boolean };
    assert.equal(result.isError, false);
    assert.deepEqual(result.structuredContent, JSON.parse(out));
    assert.deepEqual(result.structuredContent, (await fixture.call(path + "&us_eligibility=" + state)).json<SearchPage>());
  }
  const schema = MCP_TOOLS.find(tool => tool.name === "search_jobs")!.inputSchema;
  assert.deepEqual((schema.properties.us_eligibility as { enum: string[] }).enum, ["confirmed", "unknown"]);
});
