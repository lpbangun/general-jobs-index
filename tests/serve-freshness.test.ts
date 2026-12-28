import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, type ServeFixture, type SearchPage } from "./helpers/serve";

let fixture: ServeFixture;
let source: { provider: string; board_id: string };
const globals = globalThis as unknown as Record<string, unknown>;
before(async () => {
  fixture = await createServeFixture();
  const [template] = await fixture.driver.query<Record<string, unknown>>(
    "SELECT jobs.* FROM jobs JOIN board_sources ON board_sources.provider=jobs.provider AND board_sources.board_id=jobs.board_id WHERE jobs.status='open' LIMIT 1",
  );
  assert.ok(template);
  source = { provider: String(template.provider), board_id: String(template.board_id) };
  await fixture.driver.run("UPDATE board_sources SET enabled=1,review_status='approved',discovery_status='active',last_successful_at='2026-09-20T11:00:00.000Z',last_attempted_at='2026-09-20T11:00:00.000Z',last_error=NULL WHERE provider=? AND board_id=?", [source.provider, source.board_id]);
  const columns = Object.keys(template);
  for (let i = 0; i < 29; i++) {
    const fresh = i >= 26;
    const id = fresh ? `clockprobe-fresh-${i}` : `clockprobe-stale-${i}`;
    const row = {
      ...template, id, external_id: id, title: `Clockprobe Nurse ${id}`,
      canonical_url: `https://jobs.example.test/${id}`,
      apply_url: `https://apply.example.test/${id}?x=1&y=2`,
      first_seen_at: fresh ? "2026-09-20T08:00:00.000Z" : "2026-09-20T10:50:00.000Z",
      last_verified_at: fresh ? "2026-09-20T11:00:00.000Z" : "2026-09-20T10:50:00.000Z",
    };
    await fixture.driver.run(
      `INSERT INTO jobs (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
      columns.map(c => row[c as keyof typeof row]),
    );
  }
});
after(async () => { await fixture.dispose(); });

test("fresh-first ranks the FULL matching set before limit and preserves default order", async () => {
  const legacy = await fixture.call("/api/v1/search?q=Clockprobe&limit=20");
  assert.equal(legacy.status, 200);
  assert.ok(legacy.json<SearchPage>().data.every(r => String(r.id).includes("stale")));
  const first = await fixture.call("/api/v1/search?q=Clockprobe&freshness=first&limit=2");
  assert.equal(first.status, 200);
  const page = first.json<SearchPage>();
  assert.equal(page.page.total, 29);
  assert.ok(page.data.every(r => String(r.id).includes("fresh")));
  assert.ok(page.data.every(r => r.currently_verified_open === true));
  assert.equal(page.page.next_cursor, "v2.jobs.2");
  const next = await fixture.call("/api/v1/search?q=Clockprobe&freshness=first&limit=2&cursor=v2.jobs.2");
  assert.equal(next.status, 200);
  const ids = [...page.data, ...next.json<SearchPage>().data].map(r => r.id);
  assert.equal(new Set(ids).size, 4);
  assert.match(String(ids[2]), /fresh/);
  assert.match(String(ids[3]), /stale/);
  const home = await fixture.call("/?q=Clockprobe");
  assert.equal(home.status, 200);
  assert.ok(home.body.indexOf("clockprobe-fresh-26") < home.body.indexOf("clockprobe-stale-0"));
  assert.match(home.body, /href="https:\/\/apply\.example\.test\/clockprobe-fresh-26\?x=1&amp;y=2"/);
});

test("fresh-only, status, expiry and conditional cache use canonical clock semantics", async () => {
  const path = "/api/v1/search?q=Clockprobe&freshness=only";
  const first = await fixture.call(path);
  assert.equal(first.status, 200);
  assert.equal(first.json<SearchPage>().page.total, 3);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const watermark = first.json<SearchPage>().page.generated_at;
  const same = await fixture.call(path, { headers: { "if-none-match": first.headers.get("etag")! } });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get("cache-control"), "no-store");
  const closed = await fixture.call("/api/v1/search?q=Clockprobe&freshness=only&status=closed");
  assert.equal(closed.status, 200);
  assert.equal(closed.json<SearchPage>().page.total, 0);
  await fixture.driver.run("UPDATE jobs SET status='closed' WHERE id='clockprobe-fresh-28'");
  const all = await fixture.call(path + "&status=all");
  assert.equal(all.json<SearchPage>().page.total, 2, "even a recently verified closed row cannot be fresh");
  await fixture.driver.run("UPDATE jobs SET status='open' WHERE id='clockprobe-fresh-28'");
  globals.__GJI_FIXTURE_NOW__ = "2026-09-20T13:00:00.000Z";
  assert.equal((await fixture.call(path)).json<SearchPage>().page.total, 3, "the canonical cutoff is inclusive at exactly two hours");
  globals.__GJI_FIXTURE_NOW__ = "2026-09-20T13:01:00.000Z";
  try {
    const expired = await fixture.call(path, { headers: { "if-none-match": first.headers.get("etag")! } });
    assert.equal(expired.status, 200);
    assert.equal(expired.json<SearchPage>().page.total, 0);
    assert.equal(expired.json<SearchPage>().page.generated_at, watermark);
    const home = await fixture.call("/?q=Clockprobe");
    assert.doesNotMatch(home.body, /<strong>Currently verified-open<\/strong>/);
    assert.equal(home.headers.get("cache-control"), "no-store");
  } finally { globals.__GJI_FIXTURE_NOW__ = "2026-09-20T11:00:00.000Z"; }
});

test("disabled and later failed sources cannot qualify; freshness input is strict", async () => {
  for (const clause of ["enabled=0", "last_error='mass_deletion_guard',last_attempted_at='2026-09-20T11:01:00.000Z'"]) {
    await fixture.driver.run(`UPDATE board_sources SET ${clause} WHERE provider=? AND board_id=?`, [source.provider, source.board_id]);
    const result = await fixture.call("/api/v1/search?q=Clockprobe&freshness=only");
    assert.equal(result.status, 200);
    assert.equal(result.json<SearchPage>().page.total, 0);
    await fixture.driver.run("UPDATE board_sources SET enabled=1,last_error=NULL,last_attempted_at=last_successful_at WHERE provider=? AND board_id=?", [source.provider, source.board_id]);
  }
  for (const query of ["freshness=nope", "freshness=first&freshness=only"]) {
    assert.equal((await fixture.call("/api/v1/search?" + query)).status, 400);
  }
});

test("HTML safe Apply fallback and attribute escaping retain internal details", async () => {
  const id = "clockprobe-fresh-26";
  const path = "/?q=" + encodeURIComponent(`"Clockprobe Nurse ${id}"`);
  for (const value of ["javascript:alert(1)", "data:text/html,hi", "//evil.example/path", "https://safe.example/\nattack", "https://user:pass@evil.example"]) {
    await fixture.driver.run("UPDATE jobs SET apply_url=?,canonical_url='https://canonical.example/safe?x=1&y=2' WHERE id=?", [value, id]);
    const home = await fixture.call(path);
    assert.equal(home.status, 200);
    assert.match(home.body, /href="https:\/\/canonical\.example\/safe\?x=1&amp;y=2"/);
    assert.match(home.body, /\/api\/v1\/jobs\/clockprobe-fresh-26/);
    assert.doesNotMatch(home.body, /href="(?:javascript:|data:|\/\/evil)/);
  }
  await fixture.driver.run("UPDATE jobs SET apply_url='https://safe.example/?x=\"quoted\"&y=1',canonical_url='javascript:bad' WHERE id=?", [id]);
  const escaped = await fixture.call(path);
  assert.match(escaped.body, /href="https:\/\/safe\.example\/\?x=&quot;quoted&quot;&amp;y=1"/);
  assert.match(escaped.body, /rel="noopener noreferrer"/);
  await fixture.driver.run("UPDATE jobs SET apply_url='',canonical_url='data:bad' WHERE id=?", [id]);
  const missing = await fixture.call(path);
  assert.match(missing.body, /Application link unavailable/);
  assert.match(missing.body, /\/api\/v1\/jobs\/clockprobe-fresh-26/);
});
