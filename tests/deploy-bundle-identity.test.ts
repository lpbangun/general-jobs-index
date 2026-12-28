import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashCandidateBundle, BUNDLE_ID_SENTINEL } from "../scripts/hash-candidate-bundle.mjs";
import { runDeployWorker } from "../scripts/deploy-worker.mjs";
import { computeCandidateIdentity } from "../scripts/candidate-identity.mjs";

const ROOT = process.cwd();

test("bundle identity ignores only Wrangler's generated README timestamp and retains deployable bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gji-deployable-bundle-"));
  try {
    await writeFile(join(directory, "README.md"), "Generated at 2026-10-01T00:00:00Z\n");
    await writeFile(join(directory, "worker.js"), `const deployedBundle = "${BUNDLE_ID_SENTINEL}";\n`);
    await writeFile(join(directory, "worker.js.map"), JSON.stringify({ version: 3, sources: ["src/worker.ts"] }));
    const first = await hashCandidateBundle(directory);
    await writeFile(join(directory, "README.md"), "Generated at 2026-10-01T00:01:00Z\n");
    const second = await hashCandidateBundle(directory);
    assert.equal(first.candidate_bundle_sha256, second.candidate_bundle_sha256);
    assert.equal(first.artifact_count, 2);
    assert.deepEqual(first.excluded_artifacts, ["README.md"]);

    await writeFile(join(directory, "worker.js"), `const deployedBundle = "${"a".repeat(64)}";\n`);
    const normalizedSelfIdentity = await hashCandidateBundle(directory, "a".repeat(64));
    await writeFile(join(directory, "worker.js"), `const deployedBundle = "${"b".repeat(64)}";\n`);
    const normalizedSecondIdentity = await hashCandidateBundle(directory, "b".repeat(64));
    assert.equal(normalizedSelfIdentity.candidate_bundle_sha256, normalizedSecondIdentity.candidate_bundle_sha256,
      "only the exact self-referential deployed bundle identity value is normalized");
    await writeFile(join(directory, "worker.js"), `const deployedBundle = "${"b".repeat(64)}"; const changed = true;\n`);
    const changedExecutable = await hashCandidateBundle(directory, "b".repeat(64));
    assert.notEqual(changedExecutable.candidate_bundle_sha256, normalizedSecondIdentity.candidate_bundle_sha256);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("deploy helper builds the pinned candidate and passes its exact identities to Wrangler without deploying in this test", () => {
  const identity = computeCandidateIdentity(ROOT);
  const activationSha256 = "f".repeat(64);
  const finalDeployCalls: string[][] = [];
  const env = { ...process.env, GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: activationSha256 };
  const deployOnlyMock = (binary: string, args: readonly string[], options: Record<string, unknown>) => {
    if (binary === "pnpm") {
      finalDeployCalls.push([...args]);
      return { status: 0, stdout: "", stderr: "" };
    }
    return spawnSync(binary, [...args], options as Parameters<typeof spawnSync>[2]);
  };
  const exitCode = runDeployWorker([
    "--activation-envelope-sha256", activationSha256,
    "--source-content-sha256", identity.source_content_sha256,
    "--candidate-bundle-sha256", identity.candidate_bundle_sha256,
  ], { cwd: ROOT, env, spawnSync: deployOnlyMock, writeError: () => undefined });
  assert.equal(exitCode, 0);
  assert.equal(finalDeployCalls.length, 1);
  assert.deepEqual(finalDeployCalls[0], [
    "exec", "wrangler", "deploy",
    "--define", `__DEPLOYED_SHA__:\"${identity.base_git_sha}\"`,
    "--define", `__DEPLOYED_CONTENT_SHA256__:\"${identity.source_content_sha256}\"`,
    "--define", `__DEPLOYED_BUNDLE_SHA256__:\"${identity.candidate_bundle_sha256}\"`,
  ]);
});
