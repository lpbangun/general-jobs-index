// Test-only helper (not a ported file): reads the data-only fixtures under
// `fixtures/`. Tests import fixtures read-only and never write to them.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const fixturesRoot = fileURLToPath(new URL("../../fixtures/", import.meta.url));

export function readFixtureText(relativePath: string): string {
  return readFileSync(new URL(relativePath, new URL("../../fixtures/", import.meta.url)), "utf8");
}

export function readFixtureJson(relativePath: string): unknown {
  return JSON.parse(readFixtureText(relativePath));
}
