// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.
export const DISCOVERY_RETRY_BASE_MS = 6 * 60 * 60 * 1_000;
export const DISCOVERY_RETRY_MAX_MS = 7 * 24 * 60 * 60 * 1_000;
export const DISCOVERY_ACTIVATION_DEFER_MS = 2 * 60 * 60 * 1_000;

export type DiscoveryOutcome =
  | "activated"
  | "ambiguous"
  | "canonical_fetch_failed"
  | "canonical_source_found"
  | "no_ats_detected"
  | "no_us_openings"
  | "probe_blocked"
  | "probe_failed"
  | "unsupported";

// Dropped with the oh-shi discovery queue / startup registry (never ported):
// `discoveryPermissionSql`, `discoveryRunnableSql`, `discoveryQueueOrderSql`,
// `discoveryPromotionOrderSql` — they build SQL over leave-behind tables
// (`discovery_queue`, `startup_domain_evidence`, `discovery_candidate_reviews`).
// The outcome enum and the retry/activation timing below are the ported policy.

export function isTransientDiscoveryError(error: unknown) {
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; name?: unknown; message?: unknown };
  if (candidate.name === "AbortError" || candidate.name === "TimeoutError") return true;
  if (typeof candidate.status === "number") {
    return candidate.status === 408 || candidate.status === 425 ||
      candidate.status === 429 || candidate.status >= 500;
  }
  return typeof candidate.message === "string" &&
    /timeout|timed out|abort|network|fetch failed|robots|429|5\d\d/i.test(candidate.message);
}

export function discoveryRetryAt(
  attemptedAt: string,
  attemptCount: number,
  retryAfterMs: number | null = null
) {
  const exponential = Math.min(
    DISCOVERY_RETRY_MAX_MS,
    DISCOVERY_RETRY_BASE_MS * 2 ** Math.max(0, Math.trunc(attemptCount) - 1)
  );
  const delay = Math.max(exponential, Math.max(0, retryAfterMs || 0));
  return new Date(Date.parse(attemptedAt) + delay).toISOString();
}

export function discoveryActivationDueAt(verifiedAt: string) {
  return new Date(Date.parse(verifiedAt) + DISCOVERY_ACTIVATION_DEFER_MS).toISOString();
}
