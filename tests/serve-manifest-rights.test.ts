import assert from "node:assert/strict";
import { test } from "node:test";
import { createServeFixture } from "./helpers/serve";

test("manifest metadata-only receipt protects search, detail, home and change text without deleting history", async () => {
  const fixture = await createServeFixture();
  try {
    const [row] = await fixture.driver.query<{ id: string; title: string; provider: string; board_id: string; summary: string; description: string }>(
      "SELECT id,title,provider,board_id,summary,description FROM jobs WHERE status='open' AND description IS NOT NULL AND summary<>'' ORDER BY id LIMIT 1",
    );
    assert.ok(row);
    await fixture.driver.run(`INSERT INTO discovery_board_receipts
      (provider,board_id,employer,domain,careers_url,receipt_json,receipt_sha256,receipt_origin,reviewed_by,reviewed_at,review_status)
      VALUES (?,?,'Fixture','fixture.test','https://fixture.test/careers',?,?,'manifest','fixture','2026-09-20T09:00:00Z','approved')`,
      [row.provider, row.board_id, JSON.stringify({ redistribution: "metadata_only" }), "a".repeat(64)]);
    const detail = await fixture.call(`/api/v1/jobs/${row.id}?fields=full`);
    const projected = detail.json<{ data: Record<string, unknown> }>().data;
    assert.equal(projected.summary, "");
    assert.equal(projected.description, undefined);
    const search = await fixture.call(`/api/v1/search?q=${encodeURIComponent(row.title)}&fields=full`);
    const found = search.json<{ data: Array<Record<string, unknown>> }>().data.find((job) => job.id === row.id);
    assert.ok(found);
    assert.equal(found.summary, "");
    assert.equal(found.description, undefined);
    const home = await fixture.call(`/?q=${encodeURIComponent(row.title)}`);
    assert.equal(home.status, 200);
    assert.ok(!home.body.includes(row.description));
    await fixture.driver.run(`INSERT INTO changes(id,entity_type,entity_id,change_type,title,description,occurred_at,source_url)
      VALUES ('manifest-rights-change','job',?,'job_updated',?,'Private expressive change text','2026-09-20T12:00:00Z','https://fixture.test/careers')`, [row.id, row.title]);
    const changes = await fixture.call("/api/v1/changes?limit=100");
    assert.equal(changes.status, 200);
    assert.ok(!changes.body.includes("Private expressive change text"));
    const [stored] = await fixture.driver.query<{ summary: string; description: string }>("SELECT summary,description FROM jobs WHERE id=?", [row.id]);
    assert.deepEqual(stored, { summary: row.summary, description: row.description });
  } finally { await fixture.dispose(); }
});
