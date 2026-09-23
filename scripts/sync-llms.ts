// Regenerate the Worker's copy of `/llms.txt` from the checked-in file.
//
// `llms.txt` (repository root) is the source of truth — the contract diffs the
// SERVED body against that file, and the licensing/docs prose points at it. A
// Worker bundle cannot read the repository at request time (and the offline test
// runner has no text-module loader), so `src/serve/llms.ts` carries a
// byte-identical copy. Run this after editing `llms.txt`:
//
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm exec tsx scripts/sync-llms.ts
//
// `tests/serve-llms.test.ts` compares the served body with the file, so a stale
// copy fails the suite instead of drifting silently.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCE_PATH = `${REPO_ROOT}llms.txt`;
const TARGET_PATH = `${REPO_ROOT}src/serve/llms.ts`;

const HEADER = `// Served \`/llms.txt\` body (architecture.md §8; VAL-READ-032…036).
//
// The checked-in \`llms.txt\` at the repository root is the source of truth: the
// contract diffs the served body against that file, and the licensing prose in
// DATA-LICENSE and the docs points at it. A Worker bundle cannot read the
// repository at request time (and the offline test runner has no text-module
// loader), so this module carries the byte-identical body. It is GENERATED —
// edit \`llms.txt\` and regenerate instead of hand-editing this file:
//
//   PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm exec tsx scripts/sync-llms.ts
//
// \`tests/serve-llms.test.ts\` compares the served body with \`llms.txt\`, so a
// stale copy fails the suite instead of drifting silently.
export const LLMS_TXT = `;

const body = readFileSync(SOURCE_PATH, "utf8");
writeFileSync(TARGET_PATH, `${HEADER}${JSON.stringify(body)};\n`);
process.stdout.write(
  `${JSON.stringify({ source: "llms.txt", target: "src/serve/llms.ts", bytes: body.length })}\n`,
);
