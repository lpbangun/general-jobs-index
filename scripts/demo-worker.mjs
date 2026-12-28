#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

function parseArgs(argv) {
  const options = { port: 8787, durationSeconds: 900, help: false };
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--") continue;
    if (flag === "--help" || flag === "-h") { options.help = true; continue; }
    const value = args[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
    i += 1;
    if (flag === "--port") options.port = Number(value);
    else if (flag === "--duration-seconds") options.durationSeconds = Number(value);
    else throw new Error(`Unsupported demo option ${flag}.`);
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
    throw new Error("--port must be an integer from 1024 through 65535.");
  }
  if (!Number.isInteger(options.durationSeconds) || options.durationSeconds < 30 || options.durationSeconds > 3600) {
    throw new Error("--duration-seconds must be an integer from 30 through 3600.");
  }
  return options;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env: process.env });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited ${signal ?? code}.`));
    });
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function waitForDurationOrExit(milliseconds, exitPromise) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("duration"), milliseconds);
    exitPromise.then(
      () => { clearTimeout(timer); resolve("exit"); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write("Usage: pnpm demo:serve -- [--port 8787] [--duration-seconds 900]\n");
    return;
  }

  const persistTo = await mkdtemp(join(tmpdir(), "gji-local-demo-"));
  let server;
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!server?.pid) return;
    if (process.platform === "win32") server.kill("SIGTERM");
    else {
      try { process.kill(-server.pid, "SIGTERM"); }
      catch { server.kill("SIGTERM"); }
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const runKey = `ingest:demo:${randomUUID()}`;
    await run("node_modules/.bin/tsx", ["src/ingest/run.ts", "--run-key", runKey,
      "--manifest", "fixtures/manifests/local-demo.json", "--local",
      "--persist-to", persistTo, "--fixtures", "--apply-schema", "--no-write-back"]);
    await run("node_modules/.bin/tsx", ["src/discovery/sync-source-receipts.ts",
      "--sources", "manifest/sources.json", "--persist-to", persistTo]);
    if (shuttingDown) return;

    server = spawn("node_modules/.bin/wrangler", ["dev", "--ip", "127.0.0.1",
      "--port", String(options.port), "--persist-to", persistTo], {
      stdio: "inherit", env: process.env, detached: process.platform !== "win32",
    });
    const serverExited = new Promise((resolve, reject) => {
      server.once("error", reject);
      server.once("exit", (code, signal) => {
        if (shuttingDown) resolve();
        else reject(new Error(`local Worker exited ${signal ?? code}.`));
      });
    });
    const baseUrl = `http://127.0.0.1:${options.port}`;
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline && !shuttingDown) {
      try {
        const response = await fetch(`${baseUrl}/api/v1/coverage`, { signal: AbortSignal.timeout(1500) });
        if (response.ok) { ready = true; break; }
      } catch { /* Wait only on this explicit loopback endpoint while Wrangler starts. */ }
      await Promise.race([delay(300), serverExited]);
    }
    if (shuttingDown) return;
    if (!ready) throw new Error("The fixture-seeded localhost Worker did not become ready within 30 seconds.");
    process.stdout.write(`\nFixture-only local demo ready: ${baseUrl}/\n`);
    process.stdout.write(`Copyable homepage URL: ${baseUrl}/\n`);
    process.stdout.write(`Bounded demo lifetime: ${options.durationSeconds} seconds; press Ctrl-C to stop sooner.\n`);
    process.stdout.write("All demo CLI/MCP calls must pass --base-url to this exact 127.0.0.1 URL.\n");
    await waitForDurationOrExit(options.durationSeconds * 1000, serverExited);
    stop();
    await new Promise((resolve) => {
      if (server.exitCode !== null) resolve();
      else server.once("exit", resolve);
    });
  } finally {
    stop();
    await rm(persistTo, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`local demo failed: ${String(error)}\n`);
  process.exitCode = 1;
});
