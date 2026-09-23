import assert from "node:assert/strict";
import { test } from "node:test";
import { isCompleteProviderPayload, normalizeProvider } from "../src/lib/ats-adapters";
import { readFixtureJson, readFixtureText } from "./helpers/fixtures";

const ashby = readFixtureJson("providers/ashby.json");
const greenhouse = readFixtureJson("providers/greenhouse.json");
const lever = readFixtureJson("providers/lever.json");
const workable = readFixtureJson("providers/workable.json");
const recruitee = readFixtureJson("providers/recruitee.json");
const smartrecruiters = readFixtureJson("providers/smartrecruiters.json");
const personio = readFixtureText("providers/personio-board.xml");

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const asRecord = (value: unknown) => value as { jobs: Array<Record<string, unknown>> };

test("the fixture payloads satisfy the ported completeness gate for every family", () => {
  assert.equal(isCompleteProviderPayload("ashby", ashby), true);
  assert.equal(isCompleteProviderPayload("greenhouse", greenhouse), true);
  assert.equal(isCompleteProviderPayload("lever", lever), true);
  assert.equal(isCompleteProviderPayload("workable", workable), true);
  assert.equal(isCompleteProviderPayload("recruitee", recruitee), true);
  assert.equal(isCompleteProviderPayload("personio", personio), true);
  assert.equal(isCompleteProviderPayload("smartrecruiters", smartrecruiters), true);
});

test("ashby: id, title, and https job url are required for every record", () => {
  const withoutUrl = clone(ashby);
  delete asRecord(withoutUrl).jobs[0].jobUrl;
  assert.equal(isCompleteProviderPayload("ashby", withoutUrl), false);

  const httpUrl = clone(ashby);
  asRecord(httpUrl).jobs[0].jobUrl = "http://jobs.ashbyhq.com/acme/ashby-1";
  assert.equal(isCompleteProviderPayload("ashby", httpUrl), false);

  assert.equal(isCompleteProviderPayload("ashby", {}), false);
  assert.equal(isCompleteProviderPayload("ashby", []), false);
  assert.equal(isCompleteProviderPayload("structured", []), false);
  assert.equal(isCompleteProviderPayload("manual", {}), false);
});

test("greenhouse: non-empty id, title, and https absolute_url are required", () => {
  const missingUrl = clone(greenhouse);
  delete asRecord(missingUrl).jobs[0].absolute_url;
  assert.equal(isCompleteProviderPayload("greenhouse", missingUrl), false);

  const emptyId = clone(greenhouse);
  asRecord(emptyId).jobs[0].id = "";
  assert.equal(isCompleteProviderPayload("greenhouse", emptyId), false);
});

test("lever: the payload is the root array and needs id, text, and an https url", () => {
  const missingText = clone(lever);
  (missingText as Array<Record<string, unknown>>)[0].text = "";
  assert.equal(isCompleteProviderPayload("lever", missingText), false);

  const wrapped = { jobs: clone(lever) };
  assert.equal(isCompleteProviderPayload("lever", wrapped), false);
});

test("recruitee: published offers with https careers and apply urls", () => {
  const unpublished = clone(recruitee);
  (unpublished as { offers: Array<Record<string, unknown>> }).offers[0].status = "archived";
  assert.equal(isCompleteProviderPayload("recruitee", unpublished), false);

  const insecureApply = clone(recruitee);
  (insecureApply as { offers: Array<Record<string, unknown>> }).offers[0].careers_apply_url =
    "http://acme.recruitee.com/o/line-cook/c/new";
  assert.equal(isCompleteProviderPayload("recruitee", insecureApply), false);
});

test("personio: the payload must be strict XML that the ported parser accepts", () => {
  assert.equal(isCompleteProviderPayload("personio", {}), false);
  assert.equal(
    isCompleteProviderPayload("personio", personio.replace("</workzag-jobs>", "")),
    false
  );
  const duplicateId = personio.replace("<id>1002</id>", "<id>1001</id>");
  assert.equal(isCompleteProviderPayload("personio", duplicateId), false);
  const unexpectedField = personio.replace(
    "<schedule>full-time</schedule>",
    "<schedule>full-time</schedule><bonus>1000</bonus>"
  );
  assert.equal(isCompleteProviderPayload("personio", unexpectedField), false);
});

test("smartrecruiters: every list record must be an active public posting with urls and text", () => {
  const inactive = clone(smartrecruiters);
  (inactive as Array<Record<string, unknown>>)[0].active = false;
  assert.equal(isCompleteProviderPayload("smartrecruiters", inactive), false);

  const internal = clone(smartrecruiters);
  (internal as Array<Record<string, unknown>>)[0].visibility = "INTERNAL";
  assert.equal(isCompleteProviderPayload("smartrecruiters", internal), false);

  const emptyDescription = clone(smartrecruiters);
  (emptyDescription as Array<Record<string, unknown>>)[0].jobAd = { sections: {} };
  assert.equal(isCompleteProviderPayload("smartrecruiters", emptyDescription), false);

  const insecure = clone(smartrecruiters);
  (insecure as Array<Record<string, unknown>>)[0].applyUrl = "http://jobs.smartrecruiters.com/acme/sr-1";
  assert.equal(isCompleteProviderPayload("smartrecruiters", insecure), false);

  // The completeness gate expects the list payload, not the per-posting detail object.
  assert.equal(isCompleteProviderPayload("smartrecruiters", (smartrecruiters as unknown[])[0]), false);
});

test("workable: the strictest gate rejects drafts, url mismatches, and identity conflicts", () => {
  const draft = clone(workable);
  asRecord(draft).jobs[0].state = "draft";
  assert.equal(isCompleteProviderPayload("workable", draft), false);

  const noApply = clone(workable);
  asRecord(noApply).jobs[0].application_url = "https://apply.workable.com/acme/j/WK1/";
  assert.equal(isCompleteProviderPayload("workable", noApply), false);

  const foreignHost = clone(workable);
  asRecord(foreignHost).jobs[0].url = "https://example.com/j/WK1";
  assert.equal(isCompleteProviderPayload("workable", foreignHost), false);

  const noDescription = clone(workable);
  asRecord(noDescription).jobs[0].description = "";
  assert.equal(isCompleteProviderPayload("workable", noDescription), false);

  const noLocation = {
    results: [
      {
        shortcode: "WK9",
        title: "Fully Remote Support Role",
        state: "",
        url: "https://apply.workable.com/acme/j/WK9/",
        application_url: "https://apply.workable.com/acme/j/WK9/apply/",
        published_on: "2026-08-05",
        description: "Answer customer questions.",
        remote: false,
        telecommuting: false,
      },
    ],
  };
  assert.equal(isCompleteProviderPayload("workable", noLocation), false);
  // The remote/telecommuting flag alone satisfies the location requirement.
  const remoteOnly = JSON.parse(JSON.stringify(noLocation)) as { results: Array<Record<string, unknown>> };
  remoteOnly.results[0].remote = true;
  assert.equal(isCompleteProviderPayload("workable", remoteOnly), true);

  // Same external id twice with a different identity is a soft conflict.
  const conflicting = clone(workable);
  const duplicate = clone(asRecord(conflicting).jobs[0]);
  duplicate.title = "Retail Associate (Nights)";
  asRecord(conflicting).jobs.push(duplicate);
  assert.equal(isCompleteProviderPayload("workable", conflicting), false);

  // The `results` container is accepted when `jobs` is absent.
  const viaResults = { results: asRecord(workable).jobs };
  assert.equal(isCompleteProviderPayload("workable", viaResults), true);
});

test("a complete payload can still normalize to fewer jobs when the US gate rejects rows", () => {
  assert.equal(isCompleteProviderPayload("workable", workable), true);
  assert.equal(normalizeProvider("workable", workable).length, 1);
  assert.equal(isCompleteProviderPayload("greenhouse", greenhouse), true);
  assert.equal(normalizeProvider("greenhouse", greenhouse).length, 2);
});
