// VAL-MAN-013/014/015 — board resolution from real link shapes.
//
// `detectAtsFromLinks` over a lead's own links resolves `provider` + `board_id`
// for all seven ATS families and for VERIFIED first-party structured pages.
// Several distinct candidates are AMBIGUOUS: the lead stays unresolved (never
// guessed), while the same candidate repeated across links still resolves.
import assert from "node:assert/strict";
import test from "node:test";
import {
  detectBoardCandidates,
  hasJobPostingJsonLd,
  probeStructuredSource,
  resolveBoardFromLinks,
  robotsDisallowsAll,
} from "../src/discovery/boards";
import { BOARD_ID_PATTERN, PROVIDER_BOARD_ID_PATTERNS } from "../manifest/schema";

const SAFE = (boardId: string) => BOARD_ID_PATTERN.test(boardId);

test("every ATS family resolves provider + board_id from its canonical link shape", () => {
  const cases: { provider: string; links: string[]; boardId: string }[] = [
    { provider: "ashby", links: ["https://jobs.ashbyhq.com/acme-labs/opening/1"], boardId: "acme-labs" },
    { provider: "greenhouse", links: ["https://job-boards.greenhouse.io/acme-health/jobs/12"], boardId: "acme-health" },
    { provider: "greenhouse", links: ["https://boards.greenhouse.io/acme-health"], boardId: "acme-health" },
    { provider: "lever", links: ["https://jobs.lever.co/acme-retired/abc"], boardId: "acme-retired" },
    { provider: "workable", links: ["https://apply.workable.com/acme-shop/j/XYZ/"], boardId: "acme-shop" },
    { provider: "recruitee", links: ["https://acme-care.recruitee.com/o/registered-nurse"], boardId: "acme-care" },
    { provider: "personio", links: ["https://acme-gastro.jobs.personio.de/job/123"], boardId: "acme-gastro.jobs.personio.de" },
    { provider: "smartrecruiters", links: ["https://careers.smartrecruiters.com/AcmeHotel/7440000123"], boardId: "AcmeHotel" },
    { provider: "smartrecruiters", links: ["https://jobs.smartrecruiters.com/AcmeHotel"], boardId: "AcmeHotel" },
  ];
  for (const { provider, links, boardId } of cases) {
    const resolution = resolveBoardFromLinks(links);
    assert.equal(resolution.resolved, true, `${provider} must resolve from ${links[0]}`);
    if (!resolution.resolved) continue;
    assert.equal(resolution.provider, provider);
    assert.equal(resolution.board_id.toLowerCase(), boardId.toLowerCase());
    assert.ok(resolution.board_id.length > 0, "a resolved board_id is never empty");
    assert.ok(SAFE(resolution.board_id), `${resolution.board_id} passes the global sanitizer`);
    assert.match(resolution.careers_url, /^https:\/\//);
  }
});

test("a VERIFIED structured page resolves to provider structured with the employer domain", () => {
  const links = ["https://acme-clinic.test/careers"];
  const unverified = resolveBoardFromLinks(links);
  assert.deepEqual(
    { resolved: unverified.resolved, reason: unverified.resolved ? null : unverified.reason },
    { resolved: false, reason: "no_candidate" },
    "a first-party career page is not structured until it is verified",
  );
  const verified = resolveBoardFromLinks(links, {
    structured: {
      careers_url: "https://acme-clinic.test/careers",
      board_id: "acme-clinic.test",
      evidence: "jsonld_jobposting",
      postings: 4,
    },
  });
  assert.equal(verified.resolved, true);
  if (!verified.resolved) return;
  assert.equal(verified.provider, "structured");
  assert.equal(verified.board_id, "acme-clinic.test");
  assert.equal(verified.careers_url, "https://acme-clinic.test/careers");
  assert.ok(SAFE(verified.board_id));
});

test("two different candidate boards are AMBIGUOUS: unresolved, never guessed", () => {
  const twoFamilies = resolveBoardFromLinks([
    "https://job-boards.greenhouse.io/acme-health",
    "https://jobs.lever.co/acme-health",
  ]);
  assert.equal(twoFamilies.resolved, false);
  if (twoFamilies.resolved) return;
  assert.equal(twoFamilies.reason, "ambiguous");
  assert.equal(twoFamilies.candidates.length, 2);

  const twoBoardsOfOneFamily = resolveBoardFromLinks([
    "https://jobs.lever.co/acme-one",
    "https://jobs.lever.co/acme-two",
  ]);
  assert.equal(twoBoardsOfOneFamily.resolved, false);
  if (twoBoardsOfOneFamily.resolved) return;
  assert.equal(twoBoardsOfOneFamily.reason, "ambiguous");
});

test("the same board repeated across links is ONE candidate and resolves", () => {
  const resolution = resolveBoardFromLinks([
    "https://jobs.ashbyhq.com/acme-labs",
    "https://jobs.ashbyhq.com/acme-labs/opening/1",
    "https://jobs.ashbyhq.com/ACME-LABS/opening/2",
  ]);
  assert.equal(resolution.resolved, true);
  if (!resolution.resolved) return;
  assert.equal(resolution.provider, "ashby");
  // The ported detection dedupes case-insensitively and keeps the spelling of
  // the link it read last; the id is the same board either way.
  assert.equal(resolution.board_id.toLowerCase(), "acme-labs");
});

test("non-family hosted boards stay unresolved (no guessed provider)", () => {
  const hosted = [
    "https://acme.bamboohr.com/careers/123",
    "https://acme.teamtailor.com/jobs/1",
    "https://acme.wd1.myworkdayjobs.com/en-US/careers/job/1",
    "https://acme.workable.com/jobs/1", // the legacy host is NOT the apply.workable.com board
  ];
  for (const link of hosted) {
    const resolution = resolveBoardFromLinks([link]);
    assert.equal(resolution.resolved, false, `${link} must not resolve`);
    if (resolution.resolved) continue;
    assert.equal(resolution.reason, "no_candidate");
    assert.equal(resolution.candidates.length, 0);
  }
  assert.deepEqual(detectBoardCandidates(hosted), []);
});

test("a malformed board segment yields no candidate instead of a repaired id", () => {
  // `safeBoard` refuses ids that fail the sanitizer (e.g. a URL-encoded space).
  const resolution = resolveBoardFromLinks(["https://jobs.lever.co/acme%20labs"]);
  assert.equal(resolution.resolved, false);
});

test("per-provider endpoint constraints hold for every resolved candidate", () => {
  const links = [
    "https://acme-care.recruitee.com/",
    "https://acme-gastro.jobs.personio.de/",
    "https://careers.smartrecruiters.com/AcmeHotel",
  ];
  const candidates = detectBoardCandidates(links);
  assert.equal(candidates.length, 3);
  for (const candidate of candidates) {
    assert.ok(SAFE(candidate.board_id), `${candidate.board_id} passes the global sanitizer`);
    const constraint = (PROVIDER_BOARD_ID_PATTERNS as Record<string, RegExp>)[candidate.provider];
    if (constraint) assert.ok(constraint.test(candidate.board_id), `${candidate.board_id} passes ${candidate.provider}`);
  }
});

test("the structured verifier requires real JobPosting evidence (offline stub)", async () => {
  const jsonLdPage = `<!doctype html><html><head>
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"Registered Nurse","datePosted":"2026-09-01","hiringOrganization":{"@type":"Organization","name":"Acme Clinic"},"jobLocation":{"@type":"Place","address":{"@type":"PostalAddress","addressLocality":"Albany","addressRegion":"NY","addressCountry":"US"}},"description":"US eligible role on the clinic floor."}</script>
    </head><body><h1>Careers</h1>
    <a class="apply" href="https://acme-clinic.test/careers/apply/1">Apply Now</a>
    </body></html>`;
  assert.equal(hasJobPostingJsonLd(jsonLdPage), true);
  assert.equal(hasJobPostingJsonLd("<html><body>no structured data</body></html>"), false);

  const stub = (body: string, status = 200): typeof fetch =>
    (async () => new Response(body, { status })) as unknown as typeof fetch;

  const qualified = await probeStructuredSource("https://acme-clinic.test/careers", {
    fetcher: stub(jsonLdPage),
    domain: "acme-clinic.test",
  });
  assert.equal(qualified.qualified, true);
  if (qualified.qualified) {
    assert.equal(qualified.evidence, "jsonld_jobposting");
    assert.equal(qualified.board_id, "acme-clinic.test");
    assert.ok(qualified.postings >= 1);
  }

  const notStructured = await probeStructuredSource("https://acme-clinic.test/careers", {
    fetcher: stub("<html><body>we are hiring, email us</body></html>"),
    domain: "acme-clinic.test",
  });
  assert.deepEqual(notStructured, { qualified: false, reason: "not_structured" });

  const httpError = await probeStructuredSource("https://acme-clinic.test/careers", {
    fetcher: stub("blocked", 403),
    domain: "acme-clinic.test",
  });
  assert.deepEqual(httpError, { qualified: false, reason: "http_error", status: 403 });
});

test("robots.txt that disallows everything stops the verification pass", () => {
  assert.equal(robotsDisallowsAll("User-agent: *\nDisallow: /\n"), true);
  assert.equal(robotsDisallowsAll("# robots\nUser-agent: *\nDisallow: /*\n"), true);
  assert.equal(robotsDisallowsAll("User-agent: *\nDisallow: /private\nAllow: /\n"), false);
  assert.equal(robotsDisallowsAll("User-agent: BadBot\nDisallow: /\n"), false);
  assert.equal(robotsDisallowsAll(""), false);
});
