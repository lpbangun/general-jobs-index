import assert from "node:assert/strict";
import { test } from "node:test";
import { SECTOR_TAXONOMY, classifyCompanyContext, normalizeSector } from "../src/lib/types";

test("the ported sector taxonomy is the stable 20-value list", () => {
  assert.equal(SECTOR_TAXONOMY.length, 20);
  assert.equal(new Set(SECTOR_TAXONOMY).size, 20);
  assert.ok(SECTOR_TAXONOMY.includes("Other"));
  assert.ok(SECTOR_TAXONOMY.includes("Healthcare"));
  assert.ok(SECTOR_TAXONOMY.includes("Logistics & Mobility"));
});

test("industry labels map into the taxonomy (cohort sectors included)", () => {
  const cases: Array<[string, string]> = [
    ["Healthcare", "Healthcare"],
    ["health care", "Healthcare"],
    ["Hospitals and Clinics", "Other"],
    ["Hospital & Health System", "Healthcare"],
    ["Manufacturing", "Hardware & Robotics"],
    ["Retail", "Food & Commerce"],
    ["Hospitality", "Food & Commerce"],
    ["Education", "Education Technology"],
    ["Financial Services", "Financial Technology"],
    ["Logistics", "Logistics & Mobility"],
    ["Biotechnology", "Biotechnology & Life Sciences"],
    ["Cybersecurity", "Cybersecurity"],
    ["Legal Services", "Legal Technology"],
    ["Business software", "Enterprise Software"],
    ["Software", "Other"],
    // Verbatim group-order quirks (identical in oh-shi @ fd0b8cc): Education's
    // `\blearning\b` pattern is tested before the AI group, and Science &
    // Research's `\bresearch\b` before it too.
    ["Machine Learning", "Education Technology"],
    ["Artificial Intelligence", "Artificial Intelligence"],
    ["AI infrastructure", "Artificial Intelligence"],
    ["Large Language Model Research", "Science & Research"],
  ];
  for (const [industry, expected] of cases) {
    assert.equal(normalizeSector(industry), expected, industry);
  }
});

test("unknown or placeholder labels fall back to Other without context", () => {
  for (const industry of ["Other", "unknown", "not specified", "General", ""]) {
    assert.equal(normalizeSector(industry), "Other", industry);
  }
  assert.equal(normalizeSector("Intergalactic Widgets"), "Other");
  // Verbatim matcher quirk: the label patterns are word-bounded and singular,
  // so an unmapped plural label such as "Hospitals and Clinics" stays Other
  // unless name/domain/description context carries the signal.
  assert.equal(normalizeSector("Hospitals and Clinics"), "Other");
  // Verbatim matcher quirk: the enterprise list names compound labels
  // ("business software", "cloud software"), so a bare "Software" label is not
  // a signal in oh-shi @ fd0b8cc and stays Other here too.
  assert.equal(normalizeSector("Software"), "Other");
});

test("placeholder labels consult name/domain/description context exactly once", () => {
  assert.equal(normalizeSector("Other", { domain: "gusto.com" }), "Human Resources");
  assert.equal(normalizeSector("Other", { domain: "https://app.gusto.com/careers" }), "Human Resources");
  assert.equal(normalizeSector("Other", { name: "Acme Robotics" }), "Hardware & Robotics");
  assert.equal(normalizeSector("Other", { description: "We build developer tools." }), "Developer Tools");
  assert.equal(normalizeSector("Other", { name: "Acme Widgets", description: "Nothing recognisable" }), "Other");
  assert.equal(classifyCompanyContext({}), null);
  assert.equal(classifyCompanyContext({ domain: "unknown.example" }), null);
});

test("an explicit non-placeholder industry is never overridden by context", () => {
  assert.equal(normalizeSector("Healthcare", { domain: "gusto.com" }), "Healthcare");
  assert.equal(normalizeSector("Retail", { name: "Acme Robotics" }), "Food & Commerce");
});
