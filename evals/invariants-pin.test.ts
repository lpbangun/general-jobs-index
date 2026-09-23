// Invariant pins: machine checks that a mission invariant is present in the
// ACTUAL code path, so a refactor cannot quietly drop it.
//
// The pins are source regexes bound to the function the runtime calls — they
// complement (never replace) the behavioral tests. Later workers extend this
// file with their own invariant pins.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function source(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), "utf8");
}

/** Comments stripped, so a pin never matches its own documentation. */
function code(relativePath: string): string {
  return source(relativePath)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

// VAL-INV-008: never auto-ingest pending (or retired) boards.
test("manifest pin: ingest selection filters review_status == approved", () => {
  const manifest = source("src/ingest/manifest.ts");
  const runner = code("src/ingest/run.ts");

  // The selection function the runner calls carries the approved-only filter.
  const selection = manifest.slice(manifest.indexOf("export function selectApprovedBoards"));
  assert.ok(selection.length > 0, "selectApprovedBoards is missing from src/ingest/manifest.ts");
  assert.match(selection, /entry\.review_status === "approved"/);
  assert.match(selection, /reason: "not_approved"/);

  // The runner selects through that function and fetches only its `approved` set.
  assert.match(runner, /const \{ approved, skipped \} = selectApprovedBoards\(entries\)/);
  assert.match(runner, /processSequentiallyIsolated\(\s*approved,/);
  assert.doesNotMatch(
    runner,
    /processSequentiallyIsolated\(\s*entries,/,
    "the fetch loop must iterate the approved selection, not the raw manifest",
  );
});
