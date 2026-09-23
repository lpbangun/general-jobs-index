import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAtsCandidatesFromLinks, detectAtsFromLinks } from "../src/lib/ats-adapters";

test("detection maps each supported ATS link family to its board identity", () => {
  const cases: Array<[string, { provider: string; boardId: string; careersUrl: string }]> = [
    [
      "https://jobs.ashbyhq.com/acme",
      { provider: "ashby", boardId: "acme", careersUrl: "https://jobs.ashbyhq.com/acme" },
    ],
    [
      "https://boards.greenhouse.io/acme/jobs/123",
      { provider: "greenhouse", boardId: "acme", careersUrl: "https://job-boards.greenhouse.io/acme" },
    ],
    [
      "https://job-boards.greenhouse.io/acme",
      { provider: "greenhouse", boardId: "acme", careersUrl: "https://job-boards.greenhouse.io/acme" },
    ],
    [
      "https://boards.greenhouse.io/embed/job_board?for=acme",
      { provider: "greenhouse", boardId: "acme", careersUrl: "https://job-boards.greenhouse.io/acme" },
    ],
    [
      "https://jobs.lever.co/acme/abc-def",
      { provider: "lever", boardId: "acme", careersUrl: "https://jobs.lever.co/acme" },
    ],
    [
      "https://apply.workable.com/acme/",
      { provider: "workable", boardId: "acme", careersUrl: "https://apply.workable.com/acme/" },
    ],
    [
      "https://acme.recruitee.com/o/role",
      { provider: "recruitee", boardId: "acme", careersUrl: "https://acme.recruitee.com/" },
    ],
    [
      "https://acme.jobs.personio.de/",
      {
        provider: "personio",
        boardId: "acme.jobs.personio.de",
        careersUrl: "https://acme.jobs.personio.de/",
      },
    ],
    [
      "https://acme.jobs.personio.com/job/1001",
      {
        provider: "personio",
        boardId: "acme.jobs.personio.com",
        careersUrl: "https://acme.jobs.personio.com/",
      },
    ],
    [
      "https://jobs.smartrecruiters.com/acme/123456",
      {
        provider: "smartrecruiters",
        boardId: "acme",
        careersUrl: "https://careers.smartrecruiters.com/acme",
      },
    ],
    [
      "https://careers.smartrecruiters.com/acme",
      {
        provider: "smartrecruiters",
        boardId: "acme",
        careersUrl: "https://careers.smartrecruiters.com/acme",
      },
    ],
  ];
  for (const [link, expected] of cases) {
    assert.deepEqual(detectAtsFromLinks([link]), expected, link);
  }
});

test("detection ignores unsupported, ambiguous, and malformed links", () => {
  const ignored = [
    "https://example.com/careers",
    "https://boards.greenhouse.io/embed/job_board?for=acme&for=other",
    "https://www.recruitee.com/o/role",
    "https://api.recruitee.com/o/role",
    "https://app.recruitee.com/o/role",
    "https://jobs.lever.co/%2e%2e",
    "https://jobs.ashbyhq.com/",
    "not a url",
  ];
  for (const link of ignored) {
    assert.equal(detectAtsFromLinks([link]), null, link);
  }
});

test("detection sanitizes board ids with the ported board-id pattern", () => {
  assert.equal(detectAtsFromLinks(["https://jobs.lever.co/%2e%2e"]), null);
  assert.equal(detectAtsFromLinks([`https://jobs.lever.co/${"a".repeat(130)}`]), null);
  assert.equal(detectAtsFromLinks([`https://jobs.lever.co/${"a".repeat(120)}`])?.boardId, "a".repeat(120));
  assert.equal(detectAtsFromLinks(["https://jobs.lever.co/Acme_Inc-2"])?.boardId, "Acme_Inc-2");
});

test("candidates are deduplicated by provider+board and sorted by that key", () => {
  const candidates = detectAtsCandidatesFromLinks([
    "https://jobs.lever.co/gamma",
    "https://jobs.ashbyhq.com/acme",
    "https://boards.greenhouse.io/beta/jobs/1",
    "https://jobs.ashbyhq.com/acme",
  ]);
  assert.deepEqual(
    candidates.map((candidate) => `${candidate.provider}:${candidate.boardId}`),
    ["ashby:acme", "greenhouse:beta", "lever:gamma"]
  );
  assert.equal(detectAtsCandidatesFromLinks([]).length, 0);
});

test("detectAtsFromLinks returns a board only when the evidence is unambiguous", () => {
  assert.equal(
    detectAtsFromLinks(["https://jobs.ashbyhq.com/acme", "https://jobs.ashbyhq.com/other"]),
    null
  );
  // Same board seen through two links is one candidate, not an ambiguity.
  assert.deepEqual(
    detectAtsFromLinks(["https://jobs.ashbyhq.com/acme", "https://jobs.ashbyhq.com/Acme/1"]),
    { provider: "ashby", boardId: "Acme", careersUrl: "https://jobs.ashbyhq.com/Acme" }
  );
  assert.equal(detectAtsFromLinks([]), null);
  const single = detectAtsFromLinks([
    "https://jobs.lever.co/acme",
    "https://jobs.lever.co/acme/abc",
  ]);
  assert.deepEqual(single, {
    provider: "lever",
    boardId: "acme",
    careersUrl: "https://jobs.lever.co/acme",
  });
});
