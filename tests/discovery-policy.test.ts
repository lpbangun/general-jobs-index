import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DISCOVERY_ACTIVATION_DEFER_MS,
  DISCOVERY_RETRY_BASE_MS,
  DISCOVERY_RETRY_MAX_MS,
  discoveryActivationDueAt,
  discoveryRetryAt,
  isTransientDiscoveryError,
  type DiscoveryOutcome,
} from "../src/lib/discovery-policy";

test("the ported discovery timing constants are unchanged", () => {
  assert.equal(DISCOVERY_RETRY_BASE_MS, 6 * 60 * 60 * 1_000);
  assert.equal(DISCOVERY_RETRY_MAX_MS, 7 * 24 * 60 * 60 * 1_000);
  assert.equal(DISCOVERY_ACTIVATION_DEFER_MS, 2 * 60 * 60 * 1_000);
});

test("the outcome enum keeps every ported value", () => {
  const outcomes: DiscoveryOutcome[] = [
    "activated",
    "ambiguous",
    "canonical_fetch_failed",
    "canonical_source_found",
    "no_ats_detected",
    "no_us_openings",
    "probe_blocked",
    "probe_failed",
    "unsupported",
  ];
  assert.equal(new Set(outcomes).size, 9);
});

test("retry timing doubles from the base and caps at one week", () => {
  const attemptedAt = "2026-09-01T00:00:00.000Z";
  assert.equal(discoveryRetryAt(attemptedAt, 1), "2026-09-01T06:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 2), "2026-09-01T12:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 3), "2026-09-02T00:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 4), "2026-09-03T00:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 5), "2026-09-05T00:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 6), "2026-09-08T00:00:00.000Z"); // capped at 7 days
  assert.equal(discoveryRetryAt(attemptedAt, 99), "2026-09-08T00:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 0), "2026-09-01T06:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, -3), "2026-09-01T06:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 1.9), "2026-09-01T06:00:00.000Z");
});

test("a Retry-After longer than the exponential wins; zero is ignored", () => {
  const attemptedAt = "2026-09-01T00:00:00.000Z";
  assert.equal(discoveryRetryAt(attemptedAt, 1, 30 * 60 * 1_000), "2026-09-01T06:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 1, 12 * 60 * 60 * 1_000), "2026-09-01T12:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 1, 0), "2026-09-01T06:00:00.000Z");
  assert.equal(discoveryRetryAt(attemptedAt, 1, -5_000), "2026-09-01T06:00:00.000Z");
  // The cap bounds the exponential, not an explicit Retry-After.
  assert.equal(discoveryRetryAt(attemptedAt, 1, 8 * 24 * 60 * 60 * 1_000), "2026-09-09T00:00:00.000Z");
});

test("activation is deferred by the ported constant", () => {
  assert.equal(
    discoveryActivationDueAt("2026-09-01T00:00:00.000Z"),
    "2026-09-01T02:00:00.000Z"
  );
});

test("transient discovery errors are classified like the ported policy", () => {
  const transient: unknown[] = [
    new TypeError("fetch failed"),
    { name: "AbortError" },
    { name: "TimeoutError" },
    { status: 408 },
    { status: 425 },
    { status: 429 },
    { status: 500 },
    { status: 503 },
    { message: "request timed out" },
    { message: "network unreachable" },
    { message: "robots.txt disallows" },
  ];
  for (const error of transient) {
    assert.equal(isTransientDiscoveryError(error), true, JSON.stringify(error));
  }
  const permanent: unknown[] = [
    null,
    undefined,
    "boom",
    42,
    {},
    { status: 400 },
    { status: 404 },
    { message: "invalid payload" },
  ];
  for (const error of permanent) {
    assert.equal(isTransientDiscoveryError(error), false, JSON.stringify(error));
  }
});
