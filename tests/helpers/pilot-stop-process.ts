// Executable offline restart fixture. Do not use --input-type=module/--eval:
// Miniflare's synchronous proxy Worker inherits those execArgv flags, breaking
// its CommonJS worker script while the caller blocks in Atomics.wait.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { MiniflareD1Driver } from "../../src/db/d1-driver";
import { runIndependentPilotStop } from "../../src/discovery/pilot-stop-cli";

const [persistTo, envelopePath, emergencyJournalRoot, lifecyclePath] = process.argv.slice(2);
if (!persistTo || !envelopePath || !emergencyJournalRoot || !lifecyclePath) throw new Error("fixture arguments missing");
const event = (stage: string) => {
  const value = { at: new Date().toISOString(), pid: process.pid, stage };
  appendFileSync(lifecyclePath, `${JSON.stringify(value)}\n`);
  process.stderr.write(`${JSON.stringify(value)}\n`);
};
event("child-start");
const bytes = await readFile(envelopePath);
const hash = createHash("sha256").update(bytes).digest("hex");
event("child-D1-create-start");
const driver = await MiniflareD1Driver.create({ persistTo });
event("child-D1-create-finished");
try {
  event("child-stop-start");
  process.exitCode = await runIndependentPilotStop(["--envelope", envelopePath], {
    createDriver: () => driver, emergencyJournalRoot,
    env: { GJI_DISCOVERY_ACTIVATION_ENVELOPE_SHA256: hash },
    now: () => new Date("2026-09-01T00:00:00.000Z"),
  });
  event("child-stop-finished");
} finally {
  event("child-dispose-start");
  await driver.dispose();
  event("child-dispose-finished");
  process.stdout.write("owned-D1-dispose-finished\n");
}
