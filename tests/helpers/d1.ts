// Test-only helper (not a ported file): an offline D1 with the canonical schema.
//
// Every integration test boots its own in-memory miniflare D1 (miniflare 5-alpha
// requires `convertV4MiniflareOptions()` — the classic constructor throws) and
// applies `src/db/schema.sql` through the driver seam, exactly the way the ingest
// runner does.
import { MiniflareD1Driver, type MiniflareD1Options } from "../../src/db/d1-driver";
import { applySchema } from "../../src/db/schema-loader";

export type TestDatabase = {
  driver: MiniflareD1Driver;
  dispose(): Promise<void>;
};

export async function createTestDatabase(options: MiniflareD1Options = {}): Promise<TestDatabase> {
  const driver = await MiniflareD1Driver.create(options);
  await applySchema(driver);
  return {
    driver,
    dispose: () => driver.dispose(),
  };
}
