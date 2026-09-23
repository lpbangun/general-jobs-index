import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ROLE_FAMILIES,
  classifyRole,
  normalizeCanonicalJobDescription,
  normalizeRoleFamily,
  retainCanonicalPostingBody,
  summarizeCanonicalJob,
} from "../src/lib/job-normalization";

test("classifyRole maps the ported keyword families and falls back to Other", () => {
  const cases: Array<[string, string, string]> = [
    ["Senior Backend Engineer", "Engineering", "Engineering"],
    ["Software Developer", "", "Engineering"],
    ["People Operations Partner", "", "People operations"],
    ["Head of Talent", "", "People operations"],
    ["HR Business Partner", "", "People operations"],
    ["Recruiting Coordinator", "", "People operations"],
    ["Account Executive", "Sales", "GTM"],
    ["Growth Marketer", "", "GTM"],
    ["Chief of Staff", "", "Operations"],
    ["Strategy Manager", "", "Operations"],
    ["Data Scientist", "", "Data and research"],
    ["Biostatistician", "", "Data and research"],
    ["Product Designer", "", "Product"],
    ["Registered Nurse", "Clinical", "Other"],
    ["Warehouse Associate", "Logistics", "Other"],
    ["Line Cook", "Kitchen", "Other"],
  ];
  for (const [title, department, expected] of cases) {
    assert.equal(classifyRole(title, department), expected, `${title} / ${department}`);
    assert.ok(ROLE_FAMILIES.includes(classifyRole(title, department) as (typeof ROLE_FAMILIES)[number]));
  }
});

test("normalizeRoleFamily resolves canonical names and aliases", () => {
  assert.equal(normalizeRoleFamily("Engineering"), "Engineering");
  assert.equal(normalizeRoleFamily("engineering"), "Engineering");
  assert.equal(normalizeRoleFamily("engineer"), "Engineering");
  assert.equal(normalizeRoleFamily("data_and_research"), "Data and research");
  assert.equal(normalizeRoleFamily("Data and research"), "Data and research");
  assert.equal(normalizeRoleFamily("GTM"), "GTM");
  assert.equal(normalizeRoleFamily("People Operations"), "People operations");
  assert.equal(normalizeRoleFamily("  product  "), "Product");
  assert.equal(normalizeRoleFamily("not-a-family"), null);
});

test("descriptions are whitespace-normalized and summaries cap at 220 characters", () => {
  assert.equal(
    normalizeCanonicalJobDescription({ title: "x", descriptionPlain: "  a\n\n b   c  " }),
    "a b c"
  );
  const long = "word ".repeat(100).trim();
  const summary = summarizeCanonicalJob({ title: "Long Role", descriptionPlain: long });
  assert.equal(summary.length, 220);
  assert.equal(summary, long.slice(0, 220));
  assert.equal(
    summarizeCanonicalJob({ title: "Nurse", descriptionPlain: "   " }),
    "Canonical posting for Nurse."
  );
});

test("retainCanonicalPostingBody keeps the stored body when a snapshot omits it", () => {
  const incoming = { description: "", summary: "fresh summary", title: "t" };
  const existing = { description: "stored body", summary: "stored summary" };
  assert.deepEqual(retainCanonicalPostingBody(incoming, existing), {
    description: "stored body",
    summary: "stored summary",
    title: "t",
  });
  assert.deepEqual(retainCanonicalPostingBody(incoming, null), incoming);
  const withBody = { description: "new body", summary: "new summary" };
  assert.equal(retainCanonicalPostingBody(withBody, existing), withBody);
  assert.equal(retainCanonicalPostingBody(incoming, { description: "  " }), incoming);
});
