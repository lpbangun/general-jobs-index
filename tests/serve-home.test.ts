import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;
before(async () => { fixture = await createServeFixture(); });
after(async () => { await fixture.dispose(); });

test("home page renders accessible live search, copyable llms instructions and measured coverage", async () => {
  const [home, coverage] = await Promise.all([
    fixture.call("/"),
    fixture.call("/api/v1/coverage"),
  ]);
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(home.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(home.body, /<html lang="en">/);
  assert.match(home.body, /<form method="get" action="\/" role="search">/);
  assert.match(home.body, /for="q"/);
  assert.match(home.body, /<textarea id="agent-instructions" readonly>/);
  assert.match(home.body, /\/llms\.txt/);
  assert.match(home.body, /<a href="https:\/\/www\.arbeitnow\.com"[^>]*>Arbeitnow\.com<\/a>/,
    "the visible, named platform attribution link is present on the homepage");
  assert.doesNotMatch(home.body, /not a demo fixture/i);
  assert.match(home.body, /Automation: safe-disabled; automatic admission: safe-disabled/);
  assert.doesNotMatch(home.body, /<script\b/i, "the front door does not need browser fetches or a client-side crawl");
  const measured = coverage.json<{ data: {
    verified_open: { fresh: number; stale: number; closed: number };
    launch_cohort: { verified_open: number };
    net_new_cohort: { verified_open: number };
  } }>().data;
  assert.match(home.body, new RegExp(`>${measured.verified_open.fresh.toLocaleString()}<`));
  assert.match(home.body, new RegExp(`>${measured.verified_open.stale.toLocaleString()}<`));
  assert.match(home.body, new RegExp(`>${measured.verified_open.closed.toLocaleString()}<`));
  assert.match(home.body, new RegExp(`>${measured.launch_cohort.verified_open.toLocaleString()}<`));
  assert.match(home.body, new RegExp(`>${measured.net_new_cohort.verified_open.toLocaleString()}<`));
});

test("home search returns actual open database rows and never inserts user text as HTML", async () => {
  const results = await fixture.call("/?q=Clinical%20Nurse");
  assert.equal(results.status, 200);
  assert.match(results.body, /Search results/);
  assert.match(results.body, /Clinical Nurse/);
  assert.match(results.body, /\/api\/v1\/jobs\//);
  const hostile = await fixture.call("/?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
  assert.equal(hostile.status, 200);
  assert.doesNotMatch(hostile.body, /<script>alert\(1\)<\/script>/);
  assert.match(hostile.body, /&lt;script&gt;/);
});

test("home preserves a non-empty lawful legacy summary", async () => {
  const api = await fixture.call("/api/v1/search?q=Clinical%20Nurse&limit=10");
  assert.equal(api.status, 200);
  const rows = api.json<{ data: Array<Record<string, unknown>> }>().data;
  const legacy = rows.find((row) => row.title === "Clinical Nurse Specialist (1 of 2)");
  assert.ok(legacy);
  assert.equal(typeof legacy.summary, "string");
  assert.ok(String(legacy.summary).length > 0);

  const fullApi = await fixture.call("/api/v1/search?q=Clinical%20Nurse&limit=10&fields=full");
  assert.equal(fullApi.status, 200);
  const fullRows = fullApi.json<{ data: Array<Record<string, unknown>> }>().data;
  const fullLegacy = fullRows.find((row) => row.title === "Clinical Nurse Specialist (1 of 2)");
  assert.ok(fullLegacy);
  assert.equal(typeof fullLegacy.summary, "string");
  assert.ok(String(fullLegacy.summary).length >= String(legacy.summary).length);

  // Fresh-first may move this stale legacy row beyond the broad query's first page.
  // Restrict to its title so this test still checks preservation of the SAME full summary.
  const home = await fixture.call("/?q=" + encodeURIComponent(`"${fullLegacy.title}"`));
  assert.equal(home.status, 200);
  assert.match(home.body, /Clinical Nurse Specialist \(1 of 2\)/);
  const article = home.body.match(/<article><h3><a[^>]*>Clinical Nurse Specialist \(1 of 2\)<\/a><\/h3>([\s\S]*?)<\/article>/);
  assert.ok(article, "the lawful legacy row is rendered as a result article");
  const paragraphs = [...article[1]!.matchAll(/<p>([\s\S]*?)<\/p>/g)];
  assert.ok(paragraphs[1], "the result article includes its summary paragraph");
  const decodedSummary = paragraphs[1]![1]!.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ({
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", 
  })[entity]!);
  assert.equal(decodedSummary, String(fullLegacy.summary), "the homepage renders the lawful full summary as semantic text");
});

test("home renders database activation state and freshness-annotates stale open rows", async () => {
  const [row] = await fixture.driver.query<{ id: string; title: string; provider: string; board_id: string }>(
    "SELECT id, title, provider, board_id FROM jobs WHERE status='open' ORDER BY id LIMIT 1",
  );
  assert.ok(row);
  await fixture.driver.run(
    "UPDATE board_sources SET enabled=0 WHERE provider=? AND board_id=?", [row!.provider, row!.board_id],
  );
  await fixture.driver.run(
    "UPDATE discovery_control SET automation_enabled=1, admission_enabled=1, stopped=0 WHERE id=1",
  );
  const home = await fixture.call(`/?q=${encodeURIComponent(row!.title)}`);
  assert.equal(home.status, 200);
  assert.match(home.body, /Automation: enabled; automatic admission: enabled by policy/);
  assert.match(home.body, /Not currently verified-open/);
});

test("home query parameters remain strict and HEAD carries GET headers without a body", async () => {
  const bad = await fixture.call("/?q=nurse&unknown=1");
  assert.equal(bad.status, 400);
  assert.equal(bad.json<{ error: { code: string } }>().error.code, "unknown_parameter");
  const head = await fixture.call("/", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.ok(head.headers.get("etag"));
});
