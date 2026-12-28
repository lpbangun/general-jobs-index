import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function readActivationArgs(args) {
  if (args.length === 0) return null;
  const expected = ["--activation-envelope-sha256", "--source-content-sha256", "--candidate-bundle-sha256"];
  if (args.length !== expected.length * 2 || expected.some((flag, index) => args[index * 2] !== flag)) {
    throw new Error("Refusing deploy: activation identity arguments are incomplete or out of order.");
  }
  const values = Object.fromEntries(expected.map((key, index) => [key, args[index * 2 + 1]]));
  if (!/^[a-f0-9]{64}$/i.test(values[expected[0]]) ||
      !/^[a-f0-9]{64}$/i.test(values[expected[1]]) ||
      !/^[a-f0-9]{64}$/i.test(values[expected[2]])) {
    throw new Error("Refusing deploy: activation identity hashes are malformed.");
  }
  return {
    activationSha256: values[expected[0]],
    sourceSha256: values[expected[1]],
    bundleSha256: values[expected[2]],
  };
}

export function runDeployWorker(args = process.argv.slice(2), dependencies = {}) {
  const cwd = dependencies.cwd ?? process.cwd();
  const env = dependencies.env ?? process.env;
  const spawnSyncImpl = dependencies.spawnSync ?? spawnSync;
  const writeError = dependencies.writeError ?? ((text) => process.stderr.write(text));
  const git = (gitArgs) => execFileSync("git", gitArgs, { cwd, encoding: "utf8" }).trim();
  const refuse = (message) => { writeError(`${message}\n`); return 2; };
  const activation = readActivationArgs(args);
  if (activation && env.GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256?.toLowerCase() !== activation.activationSha256.toLowerCase()) {
    return refuse("Refusing deploy: the exact approved activation-envelope hash is not in the process environment.");
  }
  const status = git(["status", "--porcelain", "--untracked-files=all"]);
  if (status && !activation) {
    return refuse("Refusing deploy: the worktree has staged, unstaged, or untracked candidate content.");
  }
  const baseGitSha = git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!/^[a-f0-9]{40}$/.test(baseGitSha)) {
    return refuse("Refusing deploy: HEAD is not a full immutable Git commit SHA.");
  }
  if (env.GJI_RELEASE_SHA && env.GJI_RELEASE_SHA !== baseGitSha) {
    return refuse("Refusing deploy: GJI_RELEASE_SHA must exactly match the immutable base commit.");
  }
  const identityRun = spawnSyncImpl(process.execPath, ["scripts/candidate-identity.mjs"], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (identityRun.error) throw identityRun.error;
  if (identityRun.status !== 0) return identityRun.status ?? 1;
  const identity = JSON.parse(identityRun.stdout);
  if (identity.identity_kind !== "gji.candidate.identity.v3" || identity.base_git_sha !== baseGitSha) {
    return refuse("Refusing deploy: candidate identity does not match the immutable base commit.");
  }
  if (activation && (identity.source_content_sha256 !== activation.sourceSha256 ||
      identity.candidate_bundle_sha256 !== activation.bundleSha256)) {
    return refuse("Refusing deploy: source/config or normalized bundle identity differs from the approved envelope.");
  }
  const deployedShaDefine = `__DEPLOYED_SHA__:\"${baseGitSha}\"`;
  const deployedContentDefine = `__DEPLOYED_CONTENT_SHA256__:\"${identity.source_content_sha256}\"`;
  const deployedBundleDefine = `__DEPLOYED_BUNDLE_SHA256__:\"${identity.candidate_bundle_sha256}\"`;
  const result = spawnSyncImpl("pnpm", ["exec", "wrangler", "deploy", "--define", deployedShaDefine,
    "--define", deployedContentDefine, "--define", deployedBundleDefine], {
    cwd,
    stdio: "inherit",
    env,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runDeployWorker();
  } catch (error) {
    process.stderr.write(`Deploy helper failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
