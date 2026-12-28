import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function candidateSourceSha256(root = process.cwd()) {
  const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  const names = [...new Set(output.toString("utf8").split("\0").filter(Boolean))].sort();
  if (!names.length) throw new Error("Candidate source tree is empty.");
  const hash = createHash("sha256");
  for (const name of names) {
    const path = resolve(root, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink()) {
      const target = Buffer.from(readlinkSync(path));
      hash.update("symlink\0");
      hash.update(name);
      hash.update("\0");
      hash.update(String(target.byteLength));
      hash.update("\0");
      hash.update(target);
      hash.update("\0");
    } else if (info.isFile()) {
      const content = readFileSync(path);
      hash.update("file\0");
      hash.update(name);
      hash.update("\0");
      hash.update(String(content.byteLength));
      hash.update("\0");
      hash.update(content);
      hash.update("\0");
    } else {
      throw new Error(`Candidate content is not a regular file: ${name}`);
    }
  }
  return { source_content_sha256: hash.digest("hex"), source_file_count: names.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(candidateSourceSha256(), null, 2)}\n`);
}
