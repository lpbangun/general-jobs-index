// Test-only helper (not a ported file): the fetch-thrower jail.
//
// The offline suite replaces the global `fetch` with a thrower so no test can
// reach the network by accident. Code under test that needs an HTTP response
// must be handed an explicit stub `fetcher` (the ported adapters all take one).
// Replacing the global is also how the ported pacing gate is exercised: the
// gate is `provider === "workable" && fetcher === fetch`, so an instrumented
// global replacement is the only way to reach the paced path.

/** Minimal fetch-input union; `RequestInfo` is not exposed by this tsconfig. */
export type FetchInput = string | URL | Request;

export type FetchJail = {
  /** URLs the thrower was asked for (empty when nothing tried to fetch). */
  calls: string[];
  restore(): void;
};

export function requestUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function installFetchThrower(): FetchJail {
  const calls: string[] = [];
  const original = globalThis.fetch;
  const thrower = (input: FetchInput) => {
    const url = requestUrl(input);
    calls.push(url);
    return Promise.reject(
      new TypeError(`fetch-thrower jail: outbound request blocked (${url})`)
    );
  };
  globalThis.fetch = thrower as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** Replace the global fetch with an instrumented stub (fixture-serving). */
export function installFetchStub(stub: typeof fetch): FetchJail {
  const calls: string[] = [];
  const original = globalThis.fetch;
  const wrapped = ((input: FetchInput, init?: RequestInit) => {
    calls.push(requestUrl(input));
    return stub(input, init);
  }) as typeof fetch;
  globalThis.fetch = wrapped;
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}
