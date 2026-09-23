import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HEADER = "// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.";
const libDir = fileURLToPath(new URL("../src/lib/", import.meta.url));

test("every src/lib/*.ts file carries the exact ported header line", () => {
  const files = readdirSync(libDir).filter((file) => file.endsWith(".ts")).sort();
  assert.ok(files.length >= 17, `expected the ported core files, found ${files.length}`);
  for (const file of files) {
    const lines = readFileSync(join(libDir, file), "utf8").split("\n");
    const matches = lines.filter((line) => line === HEADER).length;
    assert.ok(matches >= 1, `${file}: exact header line missing`);
    assert.equal(lines[0], HEADER, `${file}: header must be line 1`);
  }
});

test("the ported core exposes the guard literals verbatim", () => {
  const atsAdapters = readFileSync(join(libDir, "ats-adapters.ts"), "utf8");
  const ingestionCore = readFileSync(join(libDir, "ingestion-core.ts"), "utf8");
  const refreshIdempotency = readFileSync(join(libDir, "refresh-idempotency.ts"), "utf8");
  const changeFeed = readFileSync(join(libDir, "change-feed.ts"), "utf8");
  const retry = readFileSync(join(libDir, "canonical-fetch-retry.ts"), "utf8");

  assert.ok(atsAdapters.includes("returned an incomplete payload"));
  assert.ok(atsAdapters.includes("Incomplete payload: conflicting duplicate external id "));
  assert.ok(atsAdapters.includes('if (provider === "workable" && fetcher === fetch)'));
  assert.ok(ingestionCore.includes("MASS_DELETION_GUARD"));
  assert.ok(ingestionCore.includes("minimumExistingOpen: 20"));
  assert.ok(ingestionCore.includes("minimumMissing: 10"));
  assert.ok(ingestionCore.includes("maximumAcceptedMissingRatio: 0.5"));
  assert.ok(ingestionCore.includes("missingRatio > MASS_DELETION_GUARD.maximumAcceptedMissingRatio"));
  assert.ok(refreshIdempotency.includes("Invalid Idempotency-Key."));
  assert.ok(refreshIdempotency.includes("^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$"));
  assert.ok(changeFeed.includes("checkpoint_expired"));
  assert.ok(
    changeFeed.includes(
      "This checkpoint predates the retained change history. Run a fresh jobs query and restart from its generated_at."
    )
  );
  assert.ok(retry.includes("min(10_000, retryAfter ?? 250 * 2 ** (attempt - 1))"));
  assert.ok(retry.includes("/timeout|abort|429|5\\d\\d/i"));
});

test("no ported file hard-codes a legacy user agent", () => {
  for (const file of readdirSync(libDir).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(join(libDir, file), "utf8");
    assert.ok(!/OH-SHI\//.test(source), `${file}: legacy user agent literal`);
  }
});
