import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { candidateSourceSha256 } from "./hash-candidate-source.mjs";

const BUNDLE_ID_SENTINEL = "gji-candidate-bundle-id-v1";

function command(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    throw new Error(`Candidate identity command failed: ${binary} ${args.join(" ")} (${result.status ?? 1}).`);
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function computeCandidateIdentity(root = process.cwd()) {
  const source = candidateSourceSha256(root);
  const baseGitSha = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (!/^[a-f0-9]{40}$/i.test(baseGitSha)) throw new Error("Candidate base commit SHA is unavailable.");
  const define = [
    `__DEPLOYED_SHA__:\"${baseGitSha}\"`,
    `__DEPLOYED_CONTENT_SHA256__:\"${source.source_content_sha256}\"`,
    `__DEPLOYED_BUNDLE_SHA256__:\"${BUNDLE_ID_SENTINEL}\"`,
  ].flatMap((value) => ["--define", value]);
  const build = command("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--outdir", "dist", ...define], { cwd: root });
  process.stderr.write(build.stdout);
  process.stderr.write(build.stderr);
  const bundle = command(process.execPath, ["scripts/hash-candidate-bundle.mjs"], { cwd: root });
  const result = JSON.parse(bundle.stdout);
  if (!/^[a-f0-9]{64}$/.test(result.candidate_bundle_sha256 ?? "")) {
    throw new Error("Candidate bundle identity is invalid.");
  }
  return {
    identity_kind: "gji.candidate.identity.v3",
    base_git_sha: baseGitSha,
    source_content_sha256: source.source_content_sha256,
    candidate_bundle_sha256: result.candidate_bundle_sha256,
    source_file_count: source.source_file_count,
    bundle_artifact_count: result.artifact_count,
    bundle_excluded_artifacts: result.excluded_artifacts,
    bundle_identity_normalization: result.bundle_identity_normalization,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(computeCandidateIdentity(), null, 2)}\n`);
}
