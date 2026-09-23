import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchCanonicalBoard } from "../src/lib/ats-adapters";
import { readFixtureJson } from "./helpers/fixtures";
import { installFetchStub, type FetchInput } from "./helpers/fetch-jail";

const workable = readFixtureJson("providers/workable.json");
const ashby = readFixtureJson("providers/ashby.json");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const jsonResponse = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

test("workable requests are serialized one start per second in arrival order", async () => {
  const starts: number[] = [];
  const releases: Array<() => void> = [];
  const stub = (async () => {
    starts.push(Date.now());
    return new Promise<Response>((resolve) => {
      releases.push(() => resolve(jsonResponse(workable)));
    });
  }) as typeof fetch;
  const jail = installFetchStub(stub);
  try {
    // No explicit fetcher: the default parameter resolves to the global stub,
    // so the verbatim `fetcher === fetch` pacing gate engages.
    const pending = [
      fetchCanonicalBoard("workable", "acme"),
      fetchCanonicalBoard("workable", "acme"),
      fetchCanonicalBoard("workable", "acme"),
    ];
    await sleep(100);
    assert.equal(starts.length, 1, "the second request must wait for the first");
    assert.equal(releases.length, 1);

    releases[0]();
    await sleep(1_050);
    assert.equal(starts.length, 2, "the second request starts after the paced delay");
    assert.ok(starts[1] - starts[0] >= 750, `gap ${starts[1] - starts[0]}ms`);

    releases[1]();
    await sleep(1_050);
    assert.equal(starts.length, 3, "the third request starts after the paced delay");
    assert.ok(starts[2] - starts[1] >= 750, `gap ${starts[2] - starts[1]}ms`);

    releases[2]();
    const results = await Promise.all(pending);
    assert.deepEqual(results.map((result) => result.jobs.length), [1, 1, 1]);
    assert.deepEqual(jail.calls, [
      "https://www.workable.com/api/accounts/acme?details=true",
      "https://www.workable.com/api/accounts/acme?details=true",
      "https://www.workable.com/api/accounts/acme?details=true",
    ]);
  } finally {
    jail.restore();
  }
});

test("an explicitly injected fetcher bypasses workable pacing", async () => {
  const starts: number[] = [];
  const releases: Array<() => void> = [];
  const stub = (async () => {
    starts.push(Date.now());
    return new Promise<Response>((resolve) => {
      releases.push(() => resolve(jsonResponse(workable)));
    });
  }) as typeof fetch;
  const pending = [
    fetchCanonicalBoard("workable", "acme", stub),
    fetchCanonicalBoard("workable", "acme", stub),
  ];
  await sleep(150);
  assert.equal(starts.length, 2, "stub fetchers are not paced");
  assert.ok(Math.abs(starts[1] - starts[0]) < 250, `gap ${starts[1] - starts[0]}ms`);
  for (const release of releases) release();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((result) => result.jobs.length), [1, 1]);
});

test("non-workable boards are never paced", async () => {
  const starts: number[] = [];
  const releases: Array<() => void> = [];
  const payloadFor = (url: string) => {
    if (url.includes("greenhouse")) {
      return {
        jobs: [
          {
            id: 1,
            title: "SRE",
            location: { name: "Austin, TX" },
            absolute_url: "https://job-boards.greenhouse.io/acme/jobs/1",
          },
        ],
      };
    }
    if (url.includes("lever")) {
      return [
        {
          id: "l1",
          text: "SRE",
          hostedUrl: "https://jobs.lever.co/acme/l1",
          categories: { location: "Chicago, IL" },
        },
      ];
    }
    return ashby;
  };
  const stub = (async (input: FetchInput) => {
    const url = String(input);
    starts.push(Date.now());
    return new Promise<Response>((resolve) => {
      releases.push(() => resolve(jsonResponse(payloadFor(url))));
    });
  }) as typeof fetch;
  const jail = installFetchStub(stub);
  try {
    const pending = [
      fetchCanonicalBoard("ashby", "acme"),
      fetchCanonicalBoard("greenhouse", "acme"),
      fetchCanonicalBoard("lever", "acme"),
    ];
    await sleep(150);
    assert.equal(starts.length, 3, "all three requests start before any resolves");
    assert.ok(Math.max(...starts) - Math.min(...starts) < 250);
    for (const release of releases) release();
    const results = await Promise.all(pending);
    assert.deepEqual(results.map((result) => result.jobs.length), [2, 1, 1]);
  } finally {
    jail.restore();
  }
});
