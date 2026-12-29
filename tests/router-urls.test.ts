import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parsePosting, type Posting } from "../src/router/urls.ts";

const posting = (source: Posting["source"], id: string, host: string, requestUrl: string, pacingKey: string): Posting =>
  ({ source, id, host, requestUrl, pacingKey });

test("each accepted address becomes its one request", () => {
  for (const host of ["boards.greenhouse.io", "job-boards.greenhouse.io"]) {
    assert.deepEqual(parsePosting(`https://${host}/acme/jobs/8241616003?gh_jid=8241616003`), posting("greenhouse", "8241616003", host,
      "https://boards-api.greenhouse.io/v1/boards/acme/jobs/8241616003", "boards-api.greenhouse.io"));
  }
  assert.deepEqual(parsePosting("https://jobs.lever.co/serv-u_2/05498116-e03b"), posting("lever", "05498116-e03b", "jobs.lever.co",
    "https://api.lever.co/v0/postings/serv-u_2/05498116-e03b", "api.lever.co"));
  assert.deepEqual(parsePosting("https://jobs.ashbyhq.com/Sona/fc8e596c?embed=js"), posting("ashby", "fc8e596c", "jobs.ashbyhq.com",
    "https://jobs.ashbyhq.com/Sona/fc8e596c", "jobs.ashbyhq.com"));
  assert.deepEqual(parsePosting("https://recruiting.paylocity.com/Recruiting/Jobs/Details/2415171/"), posting("paylocity", "2415171",
    "recruiting.paylocity.com", "https://recruiting.paylocity.com/Recruiting/Jobs/Details/2415171", "recruiting.paylocity.com"));
});

test("Workday: the first host label is the tenant, a locale is dropped, the rest is kept", () => {
  const host = "agilent-2.wd105.myworkdayjobs.com";
  const expected = posting("workday", "US-CA/Admin_R1", host, `https://${host}/wday/cxs/agilent-2/careers/job/US-CA/Admin_R1`, host);
  assert.deepEqual(parsePosting(`https://${host}/careers/job/US-CA/Admin_R1`), expected);
  assert.deepEqual(parsePosting(`https://${host}/en-US/careers/job/US-CA/Admin_R1`), expected);
  assert.deepEqual(parsePosting("https://AEP.WD1.myworkdayjobs.com/x/job/Bio%C2%AE_R1"), posting("workday", "Bio%C2%AE_R1",
    "aep.wd1.myworkdayjobs.com", "https://aep.wd1.myworkdayjobs.com/wday/cxs/aep/x/job/Bio%C2%AE_R1", "aep.wd1.myworkdayjobs.com"));
});

const refused = { refused: "address not supported; open the link yourself" };

test("everything else is refused", () => {
  const linkOnly: string[] = JSON.parse(readFileSync(new URL("./fixtures/forbidden-hosts.json", import.meta.url), "utf8")).hosts;
  const gh = "https://boards.greenhouse.io/acme/jobs/1";
  const wd = "https://acme.wd1.myworkdayjobs.com/site/job";
  const addresses = [
    ...[...linkOnly, "jobs.smartrecruiters.com"].map((host) => `https://www.${host}/jobs/view/1`),
    gh.replace("https", "http"),
    gh.replace("boards.", "user:pw@boards."),
    gh.replace(".io", ".io:443"),
    gh.replace(".io", ".io."),
    "https://127.0.0.1/acme/jobs/1",
    "https://[::1]/acme/jobs/1",
    "https://boards.greenhouse.io.example.com/acme/jobs/1",
    "https://job-boards.eu.greenhouse.io/acme/jobs/1",
    "https://jobs.eu.lever.co/acme/1",
    "https://jobs.lever.co/acme/1/apply",
    "https://jobs.lever.co/acme",
    "https://jobs.lever.co/ac.me/1",
    `https://jobs.lever.co/${"a".repeat(101)}/1`,
    `https://jobs.lever.co/acme/${"1".repeat(65)}`,
    "https://jobs.lever.co/acme/../acme/1",
    "https://jobs.lever.co\\acme\\1",
    " https://jobs.lever.co/acme/1",
    "https://jobs.ashbyhq.com/acme/1_2",
    "https://recruiting.paylocity.com/Recruiting/Jobs/All/1",
    "https://acme.wd1234.myworkdayjobs.com/site/job/a",
    "https://a.b.wd1.myworkdayjobs.com/site/job/a",
    "https://acme.wd1.myworkdayjobs.com/site/details/a",
    wd,
    `${wd}/a/../../b`,
    `${wd}/%2e%2e/b`,
    `${wd}/a%2Fb`,
    `${wd}/./b`,
    `${wd}/a?source=x`,
    `${wd}/Town/Title_R1/apply`,
    `${wd}/${"a".repeat(2000)}`,
    "not a url",
    "",
  ];
  for (const address of addresses) assert.deepEqual(parsePosting(address), refused, address);
});
