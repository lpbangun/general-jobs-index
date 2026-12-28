// `/llms.txt`: the served dataset document — plain text, the real endpoint list,
// the exact license scope line, the explicit "public JSON is not a redistribution
// grant" statement and byte-equality with the checked-in file — VAL-READ-032…037
// (+ the VAL-READ-009 label leg).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServeFixture, type SearchPage, type ServeFixture } from "./helpers/serve";

const LLMS_TXT_PATH = fileURLToPath(new URL("../llms.txt", import.meta.url));
const DATA_LICENSE_PATH = fileURLToPath(new URL("../DATA-LICENSE", import.meta.url));

const LICENSE_SCOPE_LINE =
  "CC BY 4.0 applies only to project-owned material; source rights remain with their owners.";
const GEOGRAPHY_LABEL = "US-eligible postings, including global/unspecified remote";
/** The contract's mechanical negative sweep for grant phrasing (VAL-READ-035). */
const GRANT_PHRASING =
  /free to republish|public domain|republish(ing)? (is )?(allowed|permitted)|redistribut(e|ion) (is |are )?(allowed|permitted|granted)|no restrictions|unrestricted|use freely/i;

let fixture: ServeFixture;

before(async () => {
  fixture = await createServeFixture();
});

after(async () => {
  await fixture.dispose();
});

async function served(): Promise<string> {
  const call = await fixture.call("/llms.txt");
  assert.equal(call.status, 200);
  return call.body;
}

test("VAL-READ-032 llms.txt is served as plain text", async () => {
  const call = await fixture.call("/llms.txt");
  assert.equal(call.status, 200);
  const contentType = call.headers.get("content-type") as string;
  assert.match(contentType, /^text\/plain(; ?charset=[^;]+)?$/i);
  assert.ok(!call.body.startsWith("{") && !call.body.startsWith("<"), "not JSON/HTML");
  assert.ok(call.body.includes("# general-jobs-index"));
});

test("VAL-READ-036 the served body is the checked-in llms.txt (byte-identical modulo one trailing newline)", async () => {
  const file = readFileSync(LLMS_TXT_PATH, "utf8");
  const body = await served();
  const withoutTrailingNewline = body.endsWith("\n") ? body.slice(0, -1) : body;
  const fileWithoutTrailingNewline = file.endsWith("\n") ? file.slice(0, -1) : file;
  assert.equal(withoutTrailingNewline, fileWithoutTrailingNewline);
  assert.ok(body.length > 1000, "the served document must not be a stub");
});

test("VAL-READ-033 the document lists the real endpoints and nothing fictitious", async () => {
  const body = await served();
  for (const endpoint of [
    "/api/v1/search",
    "/api/v1/jobs/",
    "/api/v1/changes",
    "/api/v1/coverage",
    "/api/v1/discovery/requests",
    "/llms.txt",
  ]) {
    assert.ok(body.includes(endpoint), `the document must name ${endpoint}`);
  }
  // Every documented `/api/...` path is one of the real routes.
  const documented = [...body.matchAll(/\/api\/v1\/[a-z-]+/g)].map((match) => match[0]);
  assert.ok(documented.length >= 4);
  for (const path of documented) {
    assert.ok(
      ["/api/v1/search", "/api/v1/jobs", "/api/v1/changes", "/api/v1/coverage", "/api/v1/discovery"].includes(path),
      `fictitious endpoint documented: ${path}`,
    );
  }
});

test("VAL-READ-034 the exact license scope line is served and matches DATA-LICENSE", async () => {
  const body = await served();
  assert.ok(body.includes(LICENSE_SCOPE_LINE), "the served document must carry the scope line");
  const dataLicense = readFileSync(DATA_LICENSE_PATH, "utf8");
  assert.ok(dataLicense.includes(LICENSE_SCOPE_LINE), "DATA-LICENSE must carry the scope line");
  // One binding, one string: the sentence is served verbatim on a single line
  // (never reflowed or paraphrased) and appears exactly once in each document.
  for (const [name, text] of [
    ["llms.txt", body],
    ["DATA-LICENSE", dataLicense],
  ] as const) {
    const lines = text.split("\n").filter((line) => line.includes(LICENSE_SCOPE_LINE));
    assert.equal(lines.length, 1, `${name}: the scope sentence sits on exactly one line`);
    assert.equal(text.split(LICENSE_SCOPE_LINE).length - 1, 1, `${name}: one occurrence`);
  }
  // (The third leg of the assertion — `exports/changes.json meta.license.scope` —
  // belongs to the atomic publisher, `src/publish/snapshot.ts`.)
});

test("VAL-READ-035 public readability is explicitly NOT a redistribution grant", async () => {
  const body = await served();
  const redistributionLines = body.split("\n").filter((line) => /redistribut/i.test(line));
  assert.ok(redistributionLines.length >= 1, "the document must discuss redistribution");
  assert.ok(
    redistributionLines.some((line) => /not|no |remain(s)? with|does not grant/i.test(line)),
    "the document must explicitly negate redistribution rights",
  );
  assert.ok(!GRANT_PHRASING.test(body), "grant phrasing must not appear anywhere");
  const dataLicense = readFileSync(DATA_LICENSE_PATH, "utf8");
  assert.ok(!GRANT_PHRASING.test(dataLicense), "grant phrasing must not appear in DATA-LICENSE");
});

test("VAL-READ-009 the honest dataset label is served and no mislabel appears anywhere", async () => {
  const body = await served();
  assert.ok(body.includes(GEOGRAPHY_LABEL), "the document must carry the dataset label");
  const coverage = await fixture.call("/api/v1/coverage");
  assert.ok(coverage.body.includes(GEOGRAPHY_LABEL), "coverage must carry the dataset label");
  const search = await fixture.call("/api/v1/search?q=nurse&limit=1");
  const id = search.json<SearchPage>().data[0]?.id as string;
  const detail = await fixture.call(`/api/v1/jobs/${id}`);
  const combined = `${body}\n${coverage.body}\n${detail.body}`;
  assert.ok(!/remote-only|verified US work authorization/i.test(combined));
});

test("VAL-READ-037 ETag/304 round trip, HEAD headers and the 405 matrix", async () => {
  const first = await fixture.call("/llms.txt");
  const etag = first.headers.get("etag") as string;
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  const conditional = await fixture.call("/llms.txt", { headers: { "if-none-match": etag } });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, "");
  assert.equal(conditional.headers.get("etag"), etag);

  const head = await fixture.call("/llms.txt", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers.get("etag"), etag);
  assert.equal(head.headers.get("content-type"), first.headers.get("content-type"));

  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const call = await fixture.call("/llms.txt", { method });
    assert.equal(call.status, 405, method);
    assert.equal(call.headers.get("allow"), "GET, HEAD");
  }
});

test("unknown query parameters on /llms.txt answer 400", async () => {
  for (const param of ["foo", "q", "v", "callback"]) {
    const call = await fixture.call(`/llms.txt?${param}=1`);
    assert.equal(call.status, 400, param);
    const body = call.json<{ error: { code: string }; schema_version: string }>();
    assert.equal(body.error.code, "unknown_parameter");
    assert.equal(body.schema_version, "gji.v1");
  }
});
