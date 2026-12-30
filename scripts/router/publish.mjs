// The daily publish run (contract section 1, "Daily run"). The order lives in run();
// everything that touches the outside world is passed in as `io`.
//
//   node scripts/router/publish.mjs [--init-ledger] [--no-deploy] [--summary a|b]
//
// Needs GITHUB_REPOSITORY (owner/name, set by Actions) with a `gh` login, and ROUTER_URL,
// the live address to smoke-test. --no-deploy stops after validation: it reads the release
// but never creates or changes it, and leaves the site in dist-router/site and the new ledger
// in dist-router/run/ledger-new.parquet. Without GITHUB_REPOSITORY it counts the release as
// missing, so it needs --init-ledger.
//
// The two checks are called as:
//   pnpm router:validate --dir <built site>
//   pnpm router:smoke --url <ROUTER_URL> --build-id <id the live meta.json must show>
// Each exits non-zero on failure.

import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const RELEASE = "router-ledger";
const DEPLOYED = "deployed.json";
const LEDGER = /^ledger-\d{8}T\d{6}-[0-9a-f]{12}\.parquet$/;
const KEEP = 7;
const INPUT = "dist-router/input";
const CACHE = "dist-router/cache";
const SITE = "dist-router/site";
const WORK = "dist-router/run";
const WRANGLER_CONFIG = "wrangler.router.toml";

/**
 * io:
 *   listRelease()          asset names, or null only when the release does not exist
 *   createRelease()
 *   download(name, path)   release asset to a local file
 *   upload(path, name)     local file to a release asset, replacing one of that name
 *   remove(name)           delete a release asset
 *   read(path) -> Buffer, write(path, text)   local files
 *   fetchInputs(dir)       into an emptied dir
 *   build({ inputDir, outDir, ledger, initLedger, ledgerOut, summary, baseline }) -> { build_id, rows }
 *   validate(outDir), deploy(outDir), smoke(buildId)
 *   liveVersion()          id of the version serving, or null only when there is none
 *   rollback(versionId)
 */
export async function run(io, { initLedger = false, noDeploy = false, summary = "a" } = {}) {
  let files = await io.listRelease();
  if (files === null) {
    if (!initLedger) throw new Error(`release ${RELEASE} does not exist; a first run needs --init-ledger`);
    if (!noDeploy) await io.createRelease();
    files = [];
  }
  const ledgers = files.filter((name) => LEDGER.test(name)).sort();
  const newest = ledgers.at(-1);
  if (!newest && !initLedger) throw new Error("no ledger in the release; only --init-ledger may begin an empty one");

  // With no ledger listed nothing is written here, and the build starts an empty one.
  const ledger = `${WORK}/ledger.parquet`;
  if (newest) await io.download(newest, ledger);
  let baseline;
  if (files.includes(DEPLOYED)) {
    baseline = `${WORK}/${DEPLOYED}`;
    await io.download(DEPLOYED, baseline);
  }

  await io.fetchInputs(INPUT);
  const ledgerOut = `${WORK}/ledger-new.parquet`;
  const { build_id, rows } = await io.build({
    inputDir: INPUT, outDir: SITE, ledger, initLedger: !newest, ledgerOut, summary, baseline,
  });
  await io.validate(SITE);
  if (noDeploy) return { build_id, rows };

  const name = `ledger-${build_id}.parquet`;
  await uploadLedger(io, ledgerOut, name);
  for (const old of [...ledgers, name].sort().slice(0, -KEEP)) await io.remove(old);

  // Read before deploying: a failed lookup stops here, with nothing switched.
  const previous = await io.liveVersion();
  try {
    await io.deploy(SITE);
    await io.smoke(build_id);
    await replaceDeployed(io, { build_id, rows }, baseline);
  } catch (error) {
    await restore(io, previous, error);
    throw error;
  }
  return { build_id, rows };
}

/** A ledger stays in the release only if it reads back as built; else the next run would start from it. */
async function uploadLedger(io, path, name) {
  try {
    await io.upload(path, name);
    if (!(await holds(io, name, path))) throw new Error(`${name} read back differently from what was uploaded`);
  } catch (error) {
    // An upload can arrive and still report failure.
    if (!(await holds(io, name, path).catch(() => false)) && !(await settle(io, name))) {
      throw new AggregateError([error],
        `${name} MAY BE INCOMPLETE OR WRONG in release ${RELEASE}; delete it by hand before the next run`);
    }
    throw error;
  }
}

async function replaceDeployed(io, deployed, oldFile) {
  const path = `${WORK}/deployed-new.json`;
  await io.write(path, `${JSON.stringify(deployed)}\n`);
  try {
    await io.upload(path, DEPLOYED);
  } catch (error) {
    // The old file may be gone, or the new one may have arrived although the call failed.
    if (!(await settle(io, DEPLOYED, oldFile))) {
      const todo = oldFile
        ? `upload it by hand with: ${String(await io.read(oldFile)).trim()}`
        : "delete it by hand; it may name a build that is not deployed";
      throw new AggregateError([error], `${DEPLOYED} IS MISSING OR WRONG in release ${RELEASE}; ${todo}`);
    }
    throw error;
  }
}

/** Whether release file `name` is exactly the local `file`, or is absent when there is no `file`. */
async function holds(io, name, file) {
  const files = await io.listRelease();
  if (files === null) throw new Error(`release ${RELEASE} is gone`);
  if (!file) return !files.includes(name);
  if (!files.includes(name)) return false;
  const readBack = `${WORK}/read-back`;
  await io.download(name, readBack);
  return (await io.read(readBack)).equals(await io.read(file));
}

/** Brings `name` to that state and answers whether the release now shows it, whatever the write call said. */
async function settle(io, name, file) {
  const settled = () => holds(io, name, file).catch(() => false);
  if (await settled()) return true;
  await (file ? io.upload(file, name) : io.remove(name)).catch(() => {});
  return settled();
}

/** After a failure from the deploy call on: puts `previous` back unless it is certainly still serving. */
async function restore(io, previous, error) {
  // An unreadable answer counts as changed.
  const now = await io.liveVersion().catch(() => undefined);
  if (now === previous) return;
  if (previous === null) {
    throw new Error(`${error.message}; there was no earlier version to roll back to`, { cause: error });
  }
  try {
    await io.rollback(previous);
    // wrangler can abort a rollback and still exit 0.
    if ((await io.liveVersion()) !== previous) throw new Error(`version ${previous} is not serving after the rollback`);
  } catch (rollbackError) {
    throw new AggregateError([error, rollbackError], `publish failed, and so did the rollback to ${previous}`);
  }
}

/** `wrangler(args)` resolves to stdout; a failure carries `stdout` and `stderr`. */
export function workerVersion(wrangler) {
  return async () => {
    let output;
    try {
      output = await wrangler(["deployments", "status", "--json"]);
    } catch (error) {
      const text = `${error.stdout ?? ""} ${error.stderr ?? ""}`.replace(/\s+/g, " ");
      // The two ways wrangler says there is nothing deployed: an empty list, or API code 10007 (no such Worker).
      const none = /The Worker \S+ has no deployments\./.test(text) ||
        (/\/workers\/scripts\/[^/\s)]+\/deployments\b/.test(text) && /\[code: 10007\]/.test(text));
      if (none) return null;
      throw error;
    }
    const serving = JSON.parse(output).versions.find((version) => version.percentage === 100);
    if (!serving) throw new Error("no single version is serving all traffic");
    return serving.version_id;
  };
}

/** The release actions through `gh`. `gh(args)` resolves to stdout; a failure carries `stdout` too. */
export function githubRelease(repo, gh) {
  const api = `repos/${repo}`;
  const inRepo = ["--repo", repo];
  return {
    async listRelease() {
      let response;
      try {
        response = await gh(["api", "--include", `${api}/releases/tags/${RELEASE}`]);
      } catch (error) {
        if (!/^HTTP\/[\d.]+ 404\b/.test(error.stdout ?? "")) throw error;
        // GitHub also says 404 for a repository it will not show us; this call fails then.
        await gh(["api", api]);
        return null;
      }
      const { id } = JSON.parse(response.slice(response.search(/\r?\n\r?\n/)));
      // A broken upload stays listed in another state; it is not a file.
      const names = await gh(["api", "--paginate", `${api}/releases/${id}/assets?per_page=100`,
        "--jq", '.[] | select(.state == "uploaded") | .name']);
      return names.split("\n").filter(Boolean);
    },
    async createRelease() {
      await gh(["release", "create", RELEASE, ...inRepo, "--title", RELEASE, "--latest=false",
        "--notes", "Ledger of posting URL hashes, dates and hashed posting keys, and the last deployed build. Written by the daily run."]);
    },
    async download(name, path) {
      await gh(["release", "download", RELEASE, ...inRepo, "--pattern", name, "--output", path, "--clobber"]);
    },
    async upload(path, name) {
      // gh names the asset after the file.
      const dir = await mkdtemp(join(tmpdir(), "router-upload-"));
      try {
        const file = join(dir, basename(name));
        await copyFile(path, file);
        await gh(["release", "upload", RELEASE, file, ...inRepo, "--clobber"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async remove(name) {
      await gh(["release", "delete-asset", RELEASE, name, ...inRepo, "--yes"]);
    },
  };
}

/** Runs a command with its output shown; rejects on a non-zero exit. */
function shell(command, args) {
  return new Promise((resolve, reject) => {
    spawn(command, args, { stdio: "inherit" })
      .on("error", reject)
      .on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} exited ${code}`))));
  });
}

function realActions({ noDeploy }) {
  const repo = process.env.GITHUB_REPOSITORY;
  const url = process.env.ROUTER_URL;
  if (!noDeploy && !repo) throw new Error("GITHUB_REPOSITORY is not set");
  if (!noDeploy && !url) throw new Error("ROUTER_URL (the live address) is not set");

  const exec = promisify(execFile);
  const gh = async (args) => (await exec("gh", args, { maxBuffer: 16 * 1024 * 1024 })).stdout;
  const wrangler = async (args) =>
    (await exec("pnpm", ["exec", "wrangler", ...args, "--config", WRANGLER_CONFIG])).stdout;
  const release = repo ? githubRelease(repo, gh) : { listRelease: async () => null };

  return {
    ...release,
    read: (path) => readFile(path),
    write: (path, text) => writeFile(path, text),
    async fetchInputs(dir) {
      await rm(dir, { recursive: true, force: true });
      await shell("pnpm", ["router:fetch", "--out", dir, "--cache", CACHE]);
    },
    async build({ inputDir, outDir, ledger, initLedger, ledgerOut, summary, baseline }) {
      await rm(outDir, { recursive: true, force: true });
      await shell("pnpm", ["router:build", "--input", inputDir, "--out", outDir, "--ledger", ledger,
        ...(initLedger ? ["--init-ledger"] : []), "--ledger-out", ledgerOut, "--summary", summary,
        ...(baseline ? ["--baseline", baseline] : [])]);
      const { build_id, rows } = JSON.parse(await readFile(join(outDir, "meta.json"), "utf8"));
      return { build_id, rows };
    },
    validate: (dir) => shell("pnpm", ["router:validate", "--dir", dir]),
    // --assets so that what ships is what was just built and validated.
    deploy: (dir) => shell("pnpm", ["exec", "wrangler", "deploy", "--config", WRANGLER_CONFIG, "--assets", dir]),
    smoke: (buildId) => shell("pnpm", ["router:smoke", "--url", url, "--build-id", buildId]),
    liveVersion: workerVersion(wrangler),
    rollback: (versionId) => shell("pnpm", ["exec", "wrangler", "rollback", versionId, "--config", WRANGLER_CONFIG,
      "--yes", "--message", "router publish failed"]),
  };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: {
      "init-ledger": { type: "boolean", default: false },
      "no-deploy": { type: "boolean", default: false },
      summary: { type: "string", default: "a" },
    },
  });
  if (values.summary !== "a" && values.summary !== "b") throw new Error("--summary must be a or b");
  const options = { initLedger: values["init-ledger"], noDeploy: values["no-deploy"], summary: values.summary };

  const io = realActions(options);
  // A ledger left by an earlier run must never stand in for a downloaded one.
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  const { build_id, rows } = await run(io, options);
  console.log(`${options.noDeploy ? "built, not deployed" : "published"}: ${build_id}, ${rows} rows`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
