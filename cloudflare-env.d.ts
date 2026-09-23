// Ambient Worker types. Only `types: ["node"]` is enabled in tsconfig, so the
// Cloudflare runtime types used by the Worker are imported explicitly here and
// surfaced through the standard `Cloudflare.Env` global namespace.
import type { D1Database } from "@cloudflare/workers-types";

declare global {
  namespace Cloudflare {
    interface Env {
      /** D1 database holding jobs, changes, coverage source rows, and run receipts. */
      DB: D1Database;
    }
  }
}

export {};
