import assert from "node:assert/strict";
import { test } from "node:test";

// A computed address: publish.mjs is plain JavaScript with no declaration file.
const script = new URL("../scripts/router/publish.mjs", import.meta.url).href;
const { run, githubRelease, workerVersion } = await import(script);

const id = (day: number) => `202612${String(day).padStart(2, "0")}T060000-0123456789ab`;
const ledgerName = (day: number) => `ledger-${id(day)}.parquet`;
const deployedJson = (day: number, rows: number) => `{"build_id":"${id(day)}","rows":${rows}}\n`;

/** The release, the local disk and the live site, all in memory. The stand-in ledger maps URL to earliest date. */
function world(start: { release?: Record<string, string> | null; live?: string[] } = {}) {
  const state = {
    release: start.release ? new Map(Object.entries(start.release)) : null,
    disk: new Map<string, string>(),
    live: [...(start.live ?? [])], // deployed versions, the last one is serving
    source: { "https://x/1": "2026-12-20" } as Record<string, string>,
    day: 10,
    fail: [] as string[], // each entry makes the next call that starts with it throw
    rollbackIgnored: false,
    lose: [] as string[], // like fail, but the remote write takes effect before it throws
    corruptUpload: false,
    calls: [] as string[],
    builds: [] as { initLedger: boolean; baseline?: string; summary: string }[],
    published: {} as Record<string, { posted: string; redated: boolean }>,
  };
  const call = (text: string) => {
    state.calls.push(text);
    const hit = state.fail.findIndex((start) => text.startsWith(start));
    if (hit >= 0) throw new Error(`failed: ${state.fail.splice(hit, 1)[0]}`);
  };
  const lost = (text: string) => {
    const hit = state.lose.findIndex((start) => text.startsWith(start));
    if (hit >= 0) throw new Error(`lost: ${state.lose.splice(hit, 1)[0]}`);
  };
  const file = (path: string) => {
    const text = state.disk.get(path);
    assert.notEqual(text, undefined, `no local file ${path}`);
    return text!;
  };
  let site = "";
  const io = {
    async listRelease() {
      call("list");
      return state.release && [...state.release.keys()];
    },
    async createRelease() {
      call("create");
      state.release = new Map();
      lost("create");
    },
    async download(name: string, path: string) {
      call(`download ${name}`);
      assert.ok(state.release!.has(name), `no release file ${name}`);
      state.disk.set(path, state.release!.get(name)!);
    },
    async upload(path: string, name: string) {
      // Like gh: an existing file of that name is deleted before the new one is sent.
      const content = file(path);
      state.release!.delete(name);
      call(`upload ${name}`);
      state.release!.set(name, state.corruptUpload ? "cut off" : content);
      lost(`upload ${name}`);
    },
    async remove(name: string) {
      call(`remove ${name}`);
      state.release!.delete(name);
      lost(`remove ${name}`);
    },
    async read(path: string) {
      return Buffer.from(file(path));
    },
    async write(path: string, text: string) {
      state.disk.set(path, text);
    },
    async fetchInputs(dir: string) {
      assert.equal(dir, "dist-router/input");
      call("fetch");
    },
    async build(o: { ledger: string; initLedger: boolean; ledgerOut: string; summary: string; baseline?: string }) {
      call("build");
      state.builds.push({ initLedger: o.initLedger, baseline: o.baseline && file(o.baseline), summary: o.summary });
      const ledger: Record<string, string> = o.initLedger ? {} : JSON.parse(file(o.ledger));
      state.published = {};
      for (const [url, postedAt] of Object.entries(state.source)) {
        const first = ledger[url] && ledger[url] < postedAt ? ledger[url] : postedAt;
        ledger[url] = first;
        state.published[url] = { posted: first, redated: Date.parse(postedAt) - Date.parse(first) > 7 * 86_400_000 };
      }
      state.disk.set(o.ledgerOut, JSON.stringify(ledger));
      site = id(state.day);
      return { build_id: site, rows: Object.keys(state.source).length };
    },
    async validate(dir: string) {
      assert.equal(dir, "dist-router/site");
      call("validate");
    },
    async deploy(dir: string) {
      assert.equal(dir, "dist-router/site");
      call("deploy");
      state.live.push(site);
      call("switched");
    },
    async smoke(buildId: string) {
      call(`smoke ${buildId}`);
    },
    async liveVersion() {
      call("live");
      return state.live.at(-1) ?? null;
    },
    async rollback(version: string) {
      call(`rollback ${version}`);
      if (!state.rollbackIgnored) state.live.push(version);
    },
  };
  const assets = () => state.release && Object.fromEntries(state.release);
  return { state, io, assets };
}

const OLD_LEDGER = '{"https://x/1":"2026-12-20"}';
/** After one good run on day 9. */
const running = () =>
  world({ release: { [ledgerName(9)]: OLD_LEDGER, "deployed.json": deployedJson(9, 1) }, live: [id(9)] });

const published = [
  "fetch", "build", "validate",
  `upload ${ledgerName(10)}`, "list", `download ${ledgerName(10)}`,
  "live", "deploy", "switched", `smoke ${id(10)}`, "upload deployed.json",
];

for (const [label, release] of [["missing", null], ["empty", {}]] as const) {
  test(`first run without --init-ledger stops, release ${label}`, async () => {
    const w = world({ release });
    await assert.rejects(run(w.io), /--init-ledger/);
    assert.deepEqual(w.state.calls, ["list"]);
    assert.deepEqual(w.assets(), release);
    assert.deepEqual(w.state.live, []);
  });

  test(`first run with --init-ledger publishes, release ${label}`, async () => {
    const w = world({ release });
    await run(w.io, { initLedger: true });
    assert.deepEqual(w.state.calls, ["list", ...(release ? [] : ["create"]), ...published]);
    assert.deepEqual(w.state.builds, [{ initLedger: true, baseline: undefined, summary: "a" }]);
    assert.deepEqual(w.assets(), { [ledgerName(10)]: OLD_LEDGER, "deployed.json": deployedJson(10, 1) });
    assert.deepEqual(w.state.live, [id(10)]);
  });
}

test("a normal run starts from the newest ledger and the deployed count, even with --init-ledger", async () => {
  const w = running();
  w.state.release!.set(ledgerName(8), '{"https://x/1":"2026-12-01"}');
  await run(w.io, { initLedger: true, summary: "b" });
  assert.deepEqual(w.state.calls, ["list", `download ${ledgerName(9)}`, "download deployed.json", ...published]);
  assert.deepEqual(w.state.builds, [{ initLedger: false, baseline: deployedJson(9, 1), summary: "b" }]);
  assert.equal(w.assets()!["deployed.json"], deployedJson(10, 1));
  assert.deepEqual(w.state.live, [id(9), id(10)]);
});

const before = ["list", `download ${ledgerName(9)}`, "download deployed.json"];
const upTo = (last: string) => [...before, ...published.slice(0, published.indexOf(last) + 1)];
const ran = (w: ReturnType<typeof world>) => w.state.calls;
const old = { [ledgerName(9)]: OLD_LEDGER, "deployed.json": deployedJson(9, 1) };
const oldAndNewLedger = { ...old, [ledgerName(10)]: OLD_LEDGER };
const back = ["live", `rollback ${id(9)}`, "live"];

const failures: { name: string; fail: string; calls: string[]; assets: object; live: string[] }[] = [
  { name: "list", fail: "list", calls: ["list"], assets: old, live: [id(9)] },
  { name: "ledger download", fail: `download ${ledgerName(9)}`, calls: before.slice(0, 2), assets: old, live: [id(9)] },
  { name: "deployed.json download", fail: "download deployed.json", calls: before, assets: old, live: [id(9)] },
  { name: "fetch", fail: "fetch", calls: upTo("fetch"), assets: old, live: [id(9)] },
  { name: "build", fail: "build", calls: upTo("build"), assets: old, live: [id(9)] },
  { name: "validation", fail: "validate", calls: upTo("validate"), assets: old, live: [id(9)] },
  { name: "ledger upload", fail: `upload ${ledgerName(10)}`, calls: [...upTo(`upload ${ledgerName(10)}`), "list", "list"], assets: old, live: [id(9)] },
  { name: "version lookup", fail: "live", calls: upTo("live"), assets: oldAndNewLedger, live: [id(9)] },
  // Nothing switched, so nothing is rolled back.
  { name: "deploy before switching", fail: "deploy", calls: [...upTo("deploy"), "live"], assets: oldAndNewLedger, live: [id(9)] },
  { name: "deploy after switching", fail: "switched", calls: [...upTo("switched"), ...back],
    assets: oldAndNewLedger, live: [id(9), id(10), id(9)] },
  { name: "smoke test", fail: "smoke", calls: [...upTo(`smoke ${id(10)}`), ...back],
    assets: oldAndNewLedger, live: [id(9), id(10), id(9)] },
  { name: "deployed.json upload", fail: "upload deployed.json",
    // The listing shows no deployed.json, so the old one is sent again and read back.
    calls: [...upTo("upload deployed.json"), "list", "upload deployed.json", "list", "download deployed.json", ...back],
    assets: oldAndNewLedger, live: [id(9), id(10), id(9)] },
];
for (const { name, fail, calls, assets, live } of failures) {
  test(`failed ${name}: old version serves and deployed.json still describes it`, async () => {
    const w = running();
    w.state.fail = [fail];
    await assert.rejects(run(w.io), { message: `failed: ${fail}` });
    assert.deepEqual(ran(w), calls);
    assert.deepEqual(w.state.live, live);
    assert.deepEqual(w.assets(), assets);
  });
}

test("a failed deployed.json write after a good smoke test rolls back", async () => {
  const w = running();
  w.io.write = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(run(w.io), { message: "disk full" });
  assert.deepEqual(ran(w), [...upTo(`smoke ${id(10)}`), ...back]);
  assert.equal(w.state.live.at(-1), id(9));
  assert.deepEqual(w.assets(), oldAndNewLedger);
});

test("an unreadable version after a failure still rolls back to the earlier id", async () => {
  const w = running();
  const read = w.io.liveVersion;
  let reads = 0;
  w.io.liveVersion = async () => {
    if (++reads === 2) throw new Error("API unreachable");
    return read();
  };
  w.state.fail = ["deploy"];
  await assert.rejects(run(w.io), { message: "failed: deploy" });
  assert.ok(ran(w).includes(`rollback ${id(9)}`));
  assert.equal(w.state.live.at(-1), id(9));
});

for (const [how, set] of [
  ["throws", (w: ReturnType<typeof world>) => w.state.fail.push("rollback")],
  ["exits cleanly without switching", (w: ReturnType<typeof world>) => (w.state.rollbackIgnored = true)],
] as const) {
  test(`a rollback that ${how} reports both errors`, async () => {
    const w = running();
    w.state.fail = ["smoke"];
    set(w);
    await assert.rejects(run(w.io), (error: AggregateError) => {
      assert.ok(error.message.includes(`rollback to ${id(9)}`));
      assert.equal(error.errors[0].message, "failed: smoke");
      assert.equal(error.errors.length, 2);
      return true;
    });
    assert.equal(w.state.live.at(-1), id(10));
    assert.deepEqual(w.assets(), oldAndNewLedger);
  });
}

test("a ledger that reads back differently is removed and nothing is deployed", async () => {
  const w = running();
  w.state.corruptUpload = true;
  await assert.rejects(run(w.io), /read back differently/);
  assert.deepEqual(w.state.calls, [
    ...upTo(`download ${ledgerName(10)}`),
    "list", `download ${ledgerName(10)}`, "list", `remove ${ledgerName(10)}`, "list",
  ]);
  assert.deepEqual(w.assets(), { [ledgerName(9)]: OLD_LEDGER, "deployed.json": deployedJson(9, 1) });
  assert.deepEqual(w.state.live, [id(9)]);
});

test("only the newest 7 ledgers are kept", async () => {
  const w = running();
  for (let day = 2; day <= 8; day++) w.state.release!.set(ledgerName(day), OLD_LEDGER);
  await run(w.io);
  assert.deepEqual(w.state.calls.filter((c) => c.startsWith("remove")), [
    `remove ${ledgerName(2)}`,
    `remove ${ledgerName(3)}`,
  ]);
  assert.deepEqual(Object.keys(w.assets()!).sort(), [
    "deployed.json",
    ...[4, 5, 6, 7, 8, 9, 10].map(ledgerName),
  ]);
});

for (const [fail, switched] of [["deploy", false], ["switched", true], ["smoke", true]] as const) {
  test(`a first deploy that fails at ${fail} and is run again needs no flag and no row comparison`, async () => {
    const w = world();
    w.state.fail = [fail];
    await assert.rejects(run(w.io, { initLedger: true }), {
      message: switched ? `failed: ${fail}; there was no earlier version to roll back to` : `failed: ${fail}`,
    });
    assert.ok(!ran(w).some((c) => c.startsWith("rollback")));
    assert.deepEqual(w.state.live, switched ? [id(10)] : []);
    assert.deepEqual(w.assets(), { [ledgerName(10)]: OLD_LEDGER });

    w.state.calls = [];
    w.state.day = 11;
    await run(w.io);
    assert.deepEqual(w.state.calls, [
      "list", `download ${ledgerName(10)}`, "fetch", "build", "validate",
      `upload ${ledgerName(11)}`, "list", `download ${ledgerName(11)}`,
      "live", "deploy", "switched", `smoke ${id(11)}`, "upload deployed.json",
    ]);
    assert.deepEqual(w.state.builds[1], { initLedger: false, baseline: undefined, summary: "a" });
    assert.equal(w.assets()!["deployed.json"], deployedJson(11, 1));
    assert.equal(w.state.live.at(-1), id(11));
  });
}

test("a job first seen by a run whose deploy failed keeps that date when the source re-dates it", async () => {
  const w = running();
  w.state.source["https://x/2"] = "2026-12-02";
  w.state.fail = ["deploy"];
  await assert.rejects(run(w.io));

  w.state.day = 11;
  w.state.source["https://x/2"] = "2026-12-28";
  await run(w.io);
  assert.deepEqual(w.state.published["https://x/2"], { posted: "2026-12-02", redated: true });
  assert.deepEqual(w.state.published["https://x/1"], { posted: "2026-12-20", redated: false });
});

test("--no-deploy reads the release and changes nothing outside this machine", async () => {
  const w = running();
  const assets = w.assets();
  await run(w.io, { noDeploy: true });
  assert.deepEqual(w.state.calls, [...before, "fetch", "build", "validate"]);
  assert.deepEqual(w.assets(), assets);
  assert.deepEqual(w.state.live, [id(9)]);
});

test("--no-deploy without a release needs --init-ledger and does not create it", async () => {
  const stopped = world();
  await assert.rejects(run(stopped.io, { noDeploy: true }), /--init-ledger/);
  assert.deepEqual(stopped.state.calls, ["list"]);

  const w = world();
  await run(w.io, { noDeploy: true, initLedger: true });
  assert.deepEqual(w.state.calls, ["list", "fetch", "build", "validate"]);
  assert.equal(w.assets(), null);
});

/** `gh` answering the release call, then the assets or repository call. */
function fakeGh(release: string | { stdout: string }, other: string | Error) {
  const calls: string[] = [];
  const gh = async (args: string[]) => {
    calls.push(args.join(" "));
    const answer = calls.length === 1 ? release : other;
    if (typeof answer === "string") return answer;
    throw answer;
  };
  return { calls, list: () => githubRelease("o/r", gh).listRelease() };
}
const httpError = (status: string) => Object.assign(new Error(status), { stdout: `HTTP/2.0 ${status}\r\n\r\n{}` });

test("the release listing returns the names of its uploaded files", async () => {
  const gh = fakeGh('HTTP/2.0 200 OK\r\nServer: x\r\n\r\n{"id":42,"assets":[]}', `${ledgerName(9)}\ndeployed.json\n`);
  assert.deepEqual(await gh.list(), [ledgerName(9), "deployed.json"]);
  assert.match(gh.calls[1], /^api --paginate repos\/o\/r\/releases\/42\/assets/);
});

test("only a 404 for the release of a readable repository means it does not exist", async () => {
  const missing = fakeGh(httpError("404 Not Found"), "{}");
  assert.equal(await missing.list(), null);
  assert.deepEqual(missing.calls, ["api --include repos/o/r/releases/tags/router-ledger", "api repos/o/r"]);

  await assert.rejects(fakeGh(httpError("404 Not Found"), new Error("repository hidden")).list(), /repository hidden/);
  for (const status of ["401 Unauthorized", "403 Forbidden", "502 Bad Gateway"]) {
    await assert.rejects(fakeGh(httpError(status), "{}").list(), { message: status });
  }
  // No HTTP answer at all, though the text mentions 404.
  const offline = Object.assign(new Error("dial tcp: lookup 404.example"), { stdout: "" });
  await assert.rejects(fakeGh(offline, "{}").list(), /dial tcp/);
});

const wranglerFails = (stderr: string) =>
  workerVersion(async () => {
    throw Object.assign(new Error("wrangler exited 1"), { stdout: "", stderr });
  })();
const apiError = (note: string) =>
  `X [ERROR] A request to the Cloudflare API (/accounts/abc/workers/scripts/us-jobs/deployments) failed.\n\n  ${note}\n`;

test("the live version comes from wrangler's deployment JSON", async () => {
  const calls: string[][] = [];
  const read = workerVersion(async (args: string[]) => {
    calls.push(args);
    return '{"id":"d","versions":[{"version_id":"old","percentage":0},{"version_id":"v2","percentage":100}]}';
  });
  assert.equal(await read(), "v2");
  assert.deepEqual(calls, [["deployments", "status", "--json"]]);
  const split = '{"versions":[{"version_id":"a","percentage":50},{"version_id":"b","percentage":50}]}';
  await assert.rejects(workerVersion(async () => split)(), /no single version/);
});

test("only a missing Worker or an empty deployment list means there is no live version", async () => {
  assert.equal(await wranglerFails(apiError("This Worker does not exist on your account. [code: 10007]")), null);
  assert.equal(await wranglerFails("X [ERROR] The Worker us-jobs has no deployments.\n"), null);
  for (const stderr of [
    apiError("Authentication error [code: 10000]"),
    "X [ERROR] A request to the Cloudflare API (/accounts/abc) failed.\n\n  Not found [code: 10007]\n",
    "A fetch request failed, likely due to a connectivity issue.",
  ]) {
    await assert.rejects(wranglerFails(stderr), /wrangler exited 1/);
  }
});

/** A release with a good deployment on day 9, or with only a ledger after a first deploy that failed its smoke test. */
async function start(marker: boolean) {
  if (marker) return running();
  const w = world();
  w.state.day = 9;
  w.state.fail = ["smoke"];
  await assert.rejects(run(w.io, { initLedger: true }));
  w.state.calls = [];
  w.state.day = 10;
  return w;
}

/** The next run on day 11 publishes, comparing rows only with a build that was really deployed. */
async function nextRun(w: ReturnType<typeof world>, baseline: string | undefined) {
  w.state.day = 11;
  w.state.lose = [];
  w.state.fail = [];
  w.state.corruptUpload = false;
  await run(w.io);
  assert.equal(w.state.builds.at(-1)!.initLedger, false);
  assert.equal(w.state.builds.at(-1)!.baseline, baseline);
  assert.equal(w.assets()!["deployed.json"], deployedJson(11, 1));
  assert.equal(w.state.live.at(-1), id(11));
}

for (const marker of [true, false]) {
  const label = marker ? "with an earlier deployed.json" : "with no deployed.json yet";
  const baseline = marker ? deployedJson(9, 1) : undefined;
  const expected = () => ({
    [ledgerName(9)]: OLD_LEDGER,
    [ledgerName(10)]: OLD_LEDGER,
    ...(marker ? { "deployed.json": baseline } : {}),
  });

  test(`a ledger upload that arrives but reports failure keeps the good ledger, ${label}`, async () => {
    const w = await start(marker);
    w.state.lose = [`upload ${ledgerName(10)}`];
    await assert.rejects(run(w.io), { message: `lost: upload ${ledgerName(10)}` });
    assert.deepEqual(w.assets(), expected());
    assert.equal(w.state.live.at(-1), id(9));
    await nextRun(w, baseline);
  });

  test(`a cut-off ledger upload that reports failure is removed, ${label}`, async () => {
    const w = await start(marker);
    w.state.corruptUpload = true;
    w.state.lose = [`upload ${ledgerName(10)}`, `remove ${ledgerName(10)}`];
    await assert.rejects(run(w.io), { message: `lost: upload ${ledgerName(10)}` });
    assert.ok(!(ledgerName(10) in w.assets()!));
    await nextRun(w, baseline);
  });

  test(`a pruning remove that takes effect and reports failure loses only the old ledger, ${label}`, async () => {
    const w = await start(marker);
    for (let day = 2; day <= 8; day++) w.state.release!.set(ledgerName(day), OLD_LEDGER);
    w.state.lose = [`remove ${ledgerName(2)}`];
    await assert.rejects(run(w.io), { message: `lost: remove ${ledgerName(2)}` });
    assert.ok(!(ledgerName(2) in w.assets()!));
    assert.ok(ledgerName(10) in w.assets()!);
    assert.equal(w.assets()!["deployed.json"], baseline);
    assert.equal(w.state.live.at(-1), id(9));
    await nextRun(w, baseline);
  });

  // The second entry covers the repair itself: putting the old file back, or removing the new one.
  const repair = marker ? "upload deployed.json" : "remove deployed.json";
  for (const lose of [["upload deployed.json"], ["upload deployed.json", repair]]) {
    test(`deployed.json ${lose.length === 2 ? "upload and repair" : "upload"} reporting failure after arriving, ${label}`, async () => {
      const w = await start(marker);
      w.state.lose = [...lose];
      await assert.rejects(run(w.io), { message: "lost: upload deployed.json" });
      assert.deepEqual(w.assets(), expected());
      assert.equal(w.state.live.at(-1), id(9));
      await nextRun(w, baseline);
    });
  }

  test(`a deployed.json that cannot be repaired says what to do by hand, ${label}`, async () => {
    const w = await start(marker);
    w.state.lose = ["upload deployed.json"];
    w.state.fail = marker ? [] : ["remove deployed.json"];
    // The put-back arrives cut off, which only reading it back can show.
    const upload = w.io.upload;
    let sent = 0;
    w.io.upload = async (path: string, name: string) => {
      if (name === "deployed.json" && ++sent === 2) w.state.corruptUpload = true;
      await upload(path, name);
    };
    await assert.rejects(run(w.io), (error: Error) => {
      assert.match(error.message, /deployed\.json IS MISSING OR WRONG/);
      assert.ok(error.message.includes(marker ? `upload it by hand with: ${baseline!.trim()}` : "delete it by hand"));
      return true;
    });
    assert.equal(w.assets()!["deployed.json"], marker ? "cut off" : deployedJson(10, 1));
    assert.equal(w.state.live.at(-1), id(9));
  });
}

test("a ledger that cannot be confirmed or removed is named for removal by hand", async () => {
  const w = running();
  w.state.corruptUpload = true;
  w.state.fail = [`remove ${ledgerName(10)}`];
  await assert.rejects(run(w.io), {
    message: `${ledgerName(10)} MAY BE INCOMPLETE OR WRONG in release router-ledger; delete it by hand before the next run`,
  });
  assert.deepEqual(w.state.live, [id(9)]);
});

test("a createRelease that takes effect and reports failure leaves an empty release, which --init-ledger uses", async () => {
  const w = world();
  w.state.lose = ["create"];
  await assert.rejects(run(w.io, { initLedger: true }), { message: "lost: create" });
  assert.deepEqual(w.assets(), {});

  await assert.rejects(run(w.io), /--init-ledger/);
  w.state.calls = [];
  await run(w.io, { initLedger: true });
  assert.ok(!w.state.calls.includes("create"));
  assert.equal(w.assets()!["deployed.json"], deployedJson(10, 1));
});
