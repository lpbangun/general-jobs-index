// Multi role-families are DATA, not code (VAL-INV-014).
//
// The query path has no family-keyed branch and no family list: `role_family`
// is a plain column filter, and a family becomes filterable by existing in the
// index. These cases run ≥3 distinct families through identical mechanics — the
// plain facet and the `q` + facet intersection — and prove that a value the
// index does not know is a 400 rather than a silently empty result.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServeFixture, type SearchPage, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

async function search(query: string): Promise<SearchPage> {
  const response = await fixture.call(`/api/v1/search${query}`);
  assert.equal(response.status, 200, `expected 200 for ${query}, got ${response.status}`);
  return response.json<SearchPage>();
}

/** Families spanning the ported taxonomy and the occupational families. */
const FAMILIES = ["clinical", "trades", "education", "Engineering", "Operations", "Other"];

test("role-family facets filter ≥3 families through identical mechanics", async () => {
  for (const family of FAMILIES) {
    const facet = await search(
      `?role_family=${encodeURIComponent(family)}&limit=100&status=all`,
    );
    assert.ok(facet.data.length >= 1, `no rows for role_family=${family}`);
    for (const row of facet.data) {
      assert.equal(row.role_family, family, `facet leaked ${row.id}`);
    }
    const intersected = await search(
      `?q=posting&role_family=${encodeURIComponent(family)}&limit=100&status=all`,
    );
    assert.ok(intersected.data.length >= 1, `no intersection rows for role_family=${family}`);
    for (const row of intersected.data) {
      assert.equal(row.role_family, family, `intersection leaked ${row.id}`);
      assert.ok(
        `${row.title} ${row.summary} ${row.location}`.toLowerCase().includes("posting"),
        `intersection dropped the query for ${row.id}`,
      );
    }
    assert.ok(
      intersected.page.total <= facet.page.total,
      `intersection is not a subset for ${family}`,
    );
  }
});

test("role-family values are matched verbatim and validated against the index", async () => {
  const exact = await search("?role_family=clinical&limit=100&status=all");
  const wrongCase = await search("?role_family=CLINICAL&limit=100&status=all");
  // Matching is verbatim: the accepted-but-differently-spelled value narrows to
  // nothing rather than quietly returning rows whose value differs.
  assert.ok(exact.data.length >= 1);
  assert.equal(wrongCase.data.length, 0);
  const unknown = await fixture.call("/api/v1/search?role_family=astronaut");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json<{ error: { code: string } }>().error.code, "invalid_parameter");
});
