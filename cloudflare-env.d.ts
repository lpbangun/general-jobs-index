// Ambient Worker types. Only `types: ["node"]` is enabled in tsconfig, so the
// Cloudflare runtime types used by the Worker are imported explicitly here and
// surfaced through the standard `Cloudflare.Env` global namespace.
import type { D1Database } from "@cloudflare/workers-types";

declare global {
  /**
   * Git SHA of the built Worker, injected by the bundler (`define`) — see the
   * `[define]` block in `wrangler.toml` and `deploy/systemd/README.md`.
   * `refresh-contract.deployedSha()` reads it and requires a full 40-hex value.
   */
  const __DEPLOYED_SHA__: string;
  /** Full SHA-256 of all tracked and untracked source/config content. */
  const __DEPLOYED_CONTENT_SHA256__: string;
  /** Normalized SHA-256 of the built Worker bundle. */
  const __DEPLOYED_BUNDLE_SHA256__: string;

  namespace Cloudflare {
    interface Env {
      /** D1 database holding jobs, changes, coverage source rows, and run receipts. */
      DB: D1Database;
    }
  }
}

export {};
