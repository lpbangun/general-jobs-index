// Checks the live address after a deploy (contract section 1, "Daily run"). Uses the network.
//   node scripts/router/smoke.mjs --url URL --build-id ID
// What to search for is taken from the deployed index itself: a failure here rolls the deploy back,
// so nothing is expected that a healthy index need not hold.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

register();
const source = (name) => import(new URL(`../../src/router/${name}.ts`, import.meta.url).href);
const { PARTITIONS, TOOLS } = await source("input");
const { wordsOf } = await source("words");

const DAY = 24 * 3600 * 1000;
const MAX_ROWS = 210_000; // a larger partition is refused by search
const ROW_FILES_TRIED = 5;

/** A title the search accepts. */
const searchable = (title) => {
  const words = new Set(wordsOf(title)).size;
  return [...title].length <= 80 && words >= 1 && words <= 8;
};

async function checks({ base, buildId, send, now, log }) {
  async function get(path, init) {
    const response = await send(base + path, { ...init, signal: AbortSignal.timeout(20_000) });
    const body = await response.arrayBuffer();
    assert.equal(response.status, 200,
      `${path.split("?")[0]} answered ${response.status}: ${new TextDecoder().decode(body).slice(0, 200)}`);
    return body;
  }
  const text = async (path, init) => new TextDecoder().decode(await get(path, init));
  const json = async (path, init) => JSON.parse(await text(path, init));
  const call = (path, input) => json(`${path}?q=${encodeURIComponent(JSON.stringify(input))}`);
  const mcp = async (method, params) => (await json("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })).result;

  const meta = await json("/meta.json", { cache: "no-store" });
  assert.equal(meta.build_id, buildId, "another build is being served");

  // The largest partition a search accepts, REMOTE and UNKNOWN included: an index need not have jobs in any state.
  const fitting = PARTITIONS.filter((place) => meta.partitions[place] <= MAX_ROWS);
  const place = fitting.toSorted((a, b) => meta.partitions[b] - meta.partitions[a])[0];
  assert.ok(place, "meta.json has no partition a search accepts");

  // A title of a job posted in the last 20 days, well inside the 30 a search can ask for. Rows are in
  // title order, so a few files spread over the partition are looked at.
  const files = Math.ceil(meta.partitions[place] / 200);
  const tried = Math.min(files, ROW_FILES_TRIED);
  let title;
  let recent = false;
  for (let i = 0; i < tried && !recent; i++) {
    const data = await get(`/r/${place}/${Math.floor((i * files) / tried)}.bin`);
    const view = new DataView(data);
    const count = view.getUint32(0, true);
    const head = 8 + 4 * count;
    for (let row = 0; row < count && !recent; row++) {
      const from = head + view.getUint32(4 + 4 * row, true);
      const to = head + view.getUint32(8 + 4 * row, true);
      const [name, , , posted] = JSON.parse(new TextDecoder().decode(data.slice(from, to)));
      if (!searchable(name)) continue;
      recent = Date.parse(posted) >= now - 20 * DAY;
      if (recent || title === undefined) title = name;
    }
  }
  title ??= "manager";
  if (!recent) log(`no job of the last 20 days found in ${place}: only the shape of the answers is checked`);
  const what = `${JSON.stringify(title)} in ${place}`;
  const input = { titles: [title], states: [place], days: 30 };

  const search = await call("/search", { ...input, max_per_employer: 40, limit: 40 });
  assert.equal(search.index_built_at, meta.built_at, "the Worker reads another build");
  assert.ok(Array.isArray(search.jobs) && Number.isInteger(search.counts?.matches) && typeof search.next_step === "string",
    "the search answer is not well formed");
  assert.ok(search.jobs.every((job) => typeof job.title === "string" && typeof job.url === "string"), "the search answer has a bad job");
  if (recent) assert.ok(search.counts.matches >= 1 && search.jobs.length >= 1, `the search found no job for ${what}`);

  const { employers } = await call("/employers", input);
  assert.ok(Array.isArray(employers) && employers.every((one) => typeof one.name === "string" && one.matching_jobs >= 1),
    "the employers answer is not well formed");
  if (recent) assert.ok(employers.length >= 1, `no employer was found for ${what}`);

  // Four job sites, and the state job bank when the partition is a state.
  const isState = place !== "REMOTE" && place !== "UNKNOWN";
  const { recipes } = await call("/recipes", { titles: [title], ...(isState && { place: { state: place } }) });
  assert.equal(recipes.length, isState ? 5 : 4, "recipes");

  assert.ok((await mcp("initialize", { protocolVersion: "2025-11-25", capabilities: {} })).protocolVersion, "MCP initialize");
  assert.deepEqual((await mcp("tools/list")).tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name), "MCP tools/list");

  assert.match(await text("/"), /US jobs router/, "home page");
  assert.match(await text("/llms.txt"), /<this site>\/mcp/, "llms.txt");
  assert.match(await text("/skill.md"), /name: us-jobs/, "skill.md");
}

/** Rejects when the address does not serve build `buildId` in working order. */
export async function smoke({ url, buildId, send = fetch, now = Date.now(), pause = sleep, log = console.log }) {
  const base = url.replace(/\/+$/, "");
  // A new version takes a while to reach every location.
  for (let attempt = 1; ; attempt++) {
    try {
      return await checks({ base, buildId, send, now, log });
    } catch (error) {
      if (attempt === 3) throw error;
      log(`attempt ${attempt} failed: ${error.message.split("\n")[0]}; trying again in 30 seconds`);
      await pause(30_000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: { url: { type: "string" }, "build-id": { type: "string" } },
  });
  assert.ok(values.url && values["build-id"], "--url and --build-id are required");
  await smoke({ url: values.url, buildId: values["build-id"] });
  console.log(`live: ${values.url} serves ${values["build-id"]}`);
}
