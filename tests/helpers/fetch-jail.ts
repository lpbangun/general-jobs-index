// Test-only helper (not a ported file): the fetch-thrower jail.
//
// The offline suite replaces the global `fetch` with a thrower so no test can
// reach the network by accident. Code under test that needs an HTTP response
// must be handed an explicit stub `fetcher` (the ported adapters all take one).
// Replacing the global is also how the ported pacing gate is exercised: the
// gate is `provider === "workable" && fetcher === fetch`, so an instrumented
// global replacement is the only way to reach the paced path.
//
// The jail also reads the forbidden-host fixture (`tests/fixtures/forbidden-hosts.json`,
// the single sanctioned home of those literals — decision #66) so callers can
// assert that what a run recorded never targets a forbidden host.
import "./native-network-jail.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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

/** The forbidden-host fixture: the one file allowed to carry those literals. */
export const FORBIDDEN_HOSTS_PATH = fileURLToPath(
  new URL("../fixtures/forbidden-hosts.json", import.meta.url)
);

export type ForbiddenHosts = {
  note: string;
  hosts: string[];
};

/** Read the forbidden-host fixture (a missing/empty list is an error, not a pass). */
export function loadForbiddenHosts(path = FORBIDDEN_HOSTS_PATH): ForbiddenHosts {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { note?: unknown; hosts?: unknown };
  const hosts = Array.isArray(parsed.hosts)
    ? parsed.hosts.filter((host): host is string => typeof host === "string" && host.length > 0)
    : [];
  if (!hosts.length) throw new Error(`Forbidden-host fixture ${path} lists no hosts.`);
  return { note: typeof parsed.note === "string" ? parsed.note : "", hosts };
}

/**
 * Forbidden hosts among recorded calls (an empty array is the only pass).
 *
 * A call is a hit when its hostname equals a listed host or is a subdomain of
 * one, so a subdomain of a listed host cannot slip past a bare-host entry.
 */
export function forbiddenHostHits(
  calls: readonly string[],
  hosts: readonly string[] = loadForbiddenHosts().hosts
): string[] {
  const hits = new Set<string>();
  for (const call of calls) {
    let hostname: string;
    try {
      hostname = new URL(call).hostname.toLowerCase();
    } catch {
      continue;
    }
    for (const host of hosts) {
      const forbidden = host.toLowerCase();
      if (hostname === forbidden || hostname.endsWith(`.${forbidden}`)) {
        hits.add(`${host} <- ${call}`);
      }
    }
  }
  return [...hits].sort();
}
