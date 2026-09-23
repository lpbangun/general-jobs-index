// Per-board request/byte accounting (decision #53): the `board_runs` columns
// `requests` and `bytes` are the D5 cost-accounting source, so they are measured
// where the requests actually happen — around the fetch implementation the
// runner hands to the ported retry/pacing layer.
//
// The wrapper is deliberately passive: one counter increment per call, the
// response's byte length added, and the response returned UNTOUCHED (never
// rewrapped, never reordered, never retried here — retry/pacing stays in
// `src/lib/canonical-fetch-retry.ts` and `src/lib/ats-adapters.ts`).

export type FetchCounters = { requests: number; bytes: number };

/** A response body that cannot be measured must never fail the fetch itself. */
async function addResponseBytes(response: Response, counters: FetchCounters) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 0) {
    counters.bytes += declared;
    return;
  }
  try {
    // `clone()` tees the stream: the adapter still reads the original body.
    counters.bytes += (await response.clone().arrayBuffer()).byteLength;
  } catch {
    // Body already consumed or not measurable: the request count still stands.
  }
}

/**
 * Wrap a fetch implementation with a request/byte counter.
 *
 * Note for pacing fidelity: the ported workable gate is `fetcher === fetch`, so
 * a measured fetcher never satisfies it. The runner therefore calls the ported
 * `paceCanonicalProviderRequest` itself when it measures the REAL global fetch
 * (see `src/ingest/run.ts`) — injected stub fetchers keep the port's bypass.
 */
export function measureFetch(base: typeof fetch, counters: FetchCounters): typeof fetch {
  const measured = (async (...args: Parameters<typeof fetch>) => {
    counters.requests += 1;
    const response = await base(...args);
    await addResponseBytes(response, counters);
    return response;
  }) as typeof fetch;
  return measured;
}
