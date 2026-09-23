// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.

/**
 * User-agent identity for outbound board fetches.
 *
 * Fetch semantics (timeouts, redirects, retries, pacing) are untouched by the
 * port — only the identity strings are rebranded. Every ported module must read
 * its agent from here; none of the ported `src/lib` files may carry a hard-coded
 * legacy agent literal (architecture.md §5.4).
 *
 * Naming pattern: `<PRODUCT>/<version> <purpose>` (descriptive, honest).
 */
export const CANONICAL_VERIFIER_USER_AGENT = "GENERAL-JOBS-INDEX/1.0 canonical-job-verifier";

export const STRUCTURED_CAREER_VERIFIER_USER_AGENT =
  "GENERAL-JOBS-INDEX/1.0 structured-career-verifier";
