import assert from "node:assert/strict";
import dnsPromises from "node:dns/promises";
import https from "node:https";
import { test } from "node:test";
import { createHttpTransport, validateDiscoveryTarget } from "../src/discovery/collectors";

const publicLookup = async () => ["93.184.216.34"];

test("discovery transport blocks private and non-receipt-approved targets before fetching", async () => {
  for (const url of [
    "https://127.0.0.1/careers",
    "https://169.254.169.254/latest/meta-data/",
    "http://public.example/jobs",
    "https://user:pass@public.example/jobs",
  ]) {
    assert.throws(() => validateDiscoveryTarget(url, ["public.example"]), /discovery_ssrf_private_target_refused/);
  }
  assert.throws(() => validateDiscoveryTarget("https://other.example/jobs", ["public.example"]), /receipt_approved/);
  assert.throws(() => validateDiscoveryTarget("https://child.public.example/jobs", ["public.example"]), /receipt_approved/);
  assert.throws(() => validateDiscoveryTarget("https://public.example:8443/jobs", ["public.example"]), /private_target_refused/);
  let requests = 0;
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    fetchImpl: async () => { requests += 1; return new Response("ok"); },
    minIntervalMs: 0,
  });
  await assert.rejects(transport.get("https://other.example/jobs"), /receipt_approved/);
  assert.equal(requests, 0);
});

test("default native DNS and HTTPS transport is blocked while localhost fixture lookup remains available", async () => {
  await import("../tests/helpers/native-network-jail.mjs");
  const transport = createHttpTransport({ allowedHosts: ["public.example"], timeoutMs: 250 });
  await assert.rejects(transport.get("https://public.example/jobs"), /native-network-jail: dns\.promises\.lookup blocked/);
  const jail = (globalThis as unknown as Record<symbol, { calls: string[] }>)[
    Symbol.for("gji.test.native-network-jail")
  ];
  assert.ok(jail);
  assert.deepEqual(jail.calls, ["dns.promises.lookup:public.example"]);
  assert.deepEqual(transport.requests, [], "the transport never reaches the pinned HTTPS socket");
  assert.throws(() => https.request("https://public.example/"), /native-network-jail: https.request blocked/);
  assert.equal(jail.calls.at(-1), "https.request:https://public.example/");
  assert.equal((await dnsPromises.lookup("127.0.0.1")).address, "127.0.0.1");
});

test("every redirect target is revalidated and a private redirect is never fetched", async () => {
  const actualFetches: string[] = [];
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    minIntervalMs: 0,
    fetchImpl: async (input, init) => {
      actualFetches.push(String(input));
      assert.equal(init?.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "http://10.1.2.3/private" } });
    },
  });
  await assert.rejects(transport.get("https://public.example/start"), /discovery_ssrf_private_target_refused/);
  assert.deepEqual(actualFetches, ["https://public.example/start"]);
  assert.deepEqual(transport.requests, ["https://public.example/start"]);
});

test("redirects to a different unapproved hostname stop before the second fetch", async () => {
  const actualFetches: string[] = [];
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    minIntervalMs: 0,
    fetchImpl: async (input) => {
      actualFetches.push(String(input));
      return new Response(null, { status: 302, headers: { location: "https://other.example/" } });
    },
  });
  await assert.rejects(transport.get("https://public.example/start"), /receipt_approved/);
  assert.equal(actualFetches.length, 1);
});

test("a redirect to another receipt-approved host still cannot change authority", async () => {
  let fetches = 0;
  const transport = createHttpTransport({
    allowedHosts: ["public.example", "other.example"],
    resolveAddresses: publicLookup,
    minIntervalMs: 0,
    fetchImpl: async () => {
      fetches += 1;
      return new Response(null, { status: 302, headers: { location: "https://other.example/" } });
    },
  });
  await assert.rejects(transport.get("https://public.example/start"), /redirect_host_changed/);
  assert.equal(fetches, 1);
});

test("an injected fetch without an injected resolver cannot accidentally use real DNS", () => {
  assert.throws(() => createHttpTransport({ fetchImpl: async () => new Response("unused") }), /inject DNS answers/);
});

test("a DNS rebinding answer is pinned to the exact validated address for the TLS request", async () => {
  let resolutions = 0;
  const socketAddresses: string[] = [];
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: async () => {
      resolutions += 1;
      return [resolutions === 1 ? "93.184.216.34" : "10.0.0.8"];
    },
    requestPinned: async (_url, address) => {
      socketAddresses.push(address);
      return new Response("ok");
    },
    minIntervalMs: 0,
  });
  const result = await transport.get("https://public.example/" );
  assert.equal(result.body, "ok");
  assert.equal(resolutions, 1, "the transport does not independently resolve again when opening the socket");
  assert.deepEqual(socketAddresses, ["93.184.216.34"], "the TLS request receives the approved DNS address to pin");
});

test("concurrent calls reserve shared request and response-byte budgets before asynchronous DNS", async () => {
  let fetches = 0;
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    requestPinned: async () => {
      fetches += 1;
      await pending;
      return new Response("12345");
    },
    maxRequests: 2,
    maxResponseBytes: 5,
    maxTotalBytes: 5,
    minIntervalMs: 0,
  });
  const first = transport.get("https://public.example/one");
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(transport.get("https://public.example/two"), /cycle_byte_budget_exhausted/);
  release?.();
  assert.equal((await first).body, "12345");
  assert.equal(fetches, 1);
  assert.deepEqual(transport.requests, ["https://public.example/one"]);
});

test("DNS resolution and streamed body reads are included in the request deadline", async () => {
  const resolving = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: () => new Promise<string[]>(() => undefined),
    requestPinned: async () => new Response("unused"),
    timeoutMs: 20,
    minIntervalMs: 0,
  });
  await assert.rejects(resolving.get("https://public.example/"), /discovery_request_timeout/);
  assert.equal(resolving.requests.length, 0);

  const body = new ReadableStream<Uint8Array>();
  const reading = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    requestPinned: async () => new Response(body),
    timeoutMs: 30,
    minIntervalMs: 0,
  });
  await assert.rejects(reading.get("https://public.example/"), /discovery_request_timeout/);
});

test("an oversized partial response consumes the shared cycle-byte budget before a second get", async () => {
  let fetches = 0;
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    minIntervalMs: 0,
    maxResponseBytes: 1_000_000,
    maxTotalBytes: 2_000_000,
    fetchImpl: async () => {
      fetches += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(2_000_000)); controller.close(); },
      });
      return new Response(body);
    },
  });
  await assert.rejects(transport.get("https://public.example/partial"), /response_too_large/);
  assert.equal(transport.bytesRead, 2_000_000, "failed body chunks are charged, not refunded with the reservation");
  await assert.rejects(transport.get("https://public.example/next"), /cycle_byte_budget_exhausted/);
  assert.equal(fetches, 1, "the exhausted budget blocks another upstream request");
});

test("transport requests identity encoding and rejects unexpected compressed payloads", async () => {
  let fetches = 0;
  const transport = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    minIntervalMs: 0,
    fetchImpl: async (_url, init) => {
      fetches += 1;
      assert.equal(new Headers(init?.headers).get("accept-encoding"), "identity");
      return new Response("not decompressed", { headers: { "content-encoding": "gzip" } });
    },
  });
  await assert.rejects(transport.get("https://public.example/compressed"), /content_encoding_unsupported/);
  assert.equal(fetches, 1);
});

test("DNS answers containing private addresses and oversized streamed bodies fail closed", async () => {
  let fetched = 0;
  const privateDns = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: async () => ["169.254.1.1"],
    minIntervalMs: 0,
    fetchImpl: async () => { fetched += 1; return new Response("unused"); },
  });
  await assert.rejects(privateDns.get("https://public.example/"), /private_or_unresolved/);
  assert.equal(fetched, 0);

  const largeBody = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(5)); controller.enqueue(new Uint8Array(5)); controller.close(); },
  });
  const bounded = createHttpTransport({
    allowedHosts: ["public.example"],
    resolveAddresses: publicLookup,
    minIntervalMs: 0,
    maxResponseBytes: 8,
    maxTotalBytes: 20,
    fetchImpl: async () => new Response(largeBody),
  });
  await assert.rejects(bounded.get("https://public.example/large"), /response_too_large/);
});
