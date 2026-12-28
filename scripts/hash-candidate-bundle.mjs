import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLE_ID_SENTINEL = "gji-candidate-bundle-id-v1";
const WRANGLER_DRY_RUN_README = "README.md";

async function bundleFiles(root) {
  const found = [];
  async function walk(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      const info = await stat(path);
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) found.push(path);
      else throw new Error(`Candidate bundle contains a non-regular artifact: ${path}`);
    }
  }
  await walk(root);
  return found;
}

function replaceBytes(content, search, replacement) {
  if (search.length === 0) throw new Error("Candidate bundle normalization token cannot be empty.");
  const chunks = [];
  let offset = 0;
  let found = content.indexOf(search, offset);
  while (found !== -1) {
    chunks.push(content.subarray(offset, found), replacement);
    offset = found + search.length;
    found = content.indexOf(search, offset);
  }
  if (offset === 0) return content;
  chunks.push(content.subarray(offset));
  return Buffer.concat(chunks);
}

/** Hash every deployable dry-run artifact; exclude only Wrangler's generated root README metadata. */
export async function hashCandidateBundle(root = "dist", deployedBundleSha = process.env.GJI_NORMALIZE_BUNDLE_SHA256 ?? BUNDLE_ID_SENTINEL) {
  if (deployedBundleSha !== BUNDLE_ID_SENTINEL && !/^[a-f0-9]{64}$/i.test(deployedBundleSha)) {
    throw new Error("Candidate bundle identity normalization value is invalid.");
  }
  const found = await bundleFiles(root);
  const excluded = found.filter((file) => relative(root, file).split(sep).join("/") === WRANGLER_DRY_RUN_README);
  const files = found.filter((file) => !excluded.includes(file)).sort();
  if (!files.length) throw new Error("Candidate bundle has no deployable artifacts; run the dry-run build first.");
  const hash = createHash("sha256");
  const normalizedIdentity = Buffer.from(BUNDLE_ID_SENTINEL);
  for (const file of files) {
    const name = relative(root, file).split(sep).join("/");
    const content = await readFile(file);
    const normalized = replaceBytes(content, Buffer.from(deployedBundleSha), normalizedIdentity);
    hash.update(name);
    hash.update("\0");
    hash.update(String(normalized.byteLength));
    hash.update("\0");
    hash.update(normalized);
    hash.update("\0");
  }
  return {
    identity_kind: "normalized_candidate_bundle_sha256",
    candidate_bundle_sha256: hash.digest("hex"),
    bundle_identity_normalization: "Only the embedded __DEPLOYED_BUNDLE_SHA256__ value is replaced with gji-candidate-bundle-id-v1; Wrangler-generated root README.md is excluded as non-deployed dry-run documentation; every other artifact byte and relative path is hashed.",
    artifact_count: files.length,
    excluded_artifacts: excluded.map((file) => relative(root, file).split(sep).join("/")).sort(),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const result = await hashCandidateBundle();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
