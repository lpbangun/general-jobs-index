import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPERATION_BODY_MAX_BYTES } from "../src/discovery/operations";
import { createServeFixture, type ServeFixture } from "./helpers/serve";

let fixture: ServeFixture;
before(async () => { fixture = await createServeFixture({ lifecycle: false, corpus: false }); });
after(async () => { await fixture.dispose(); });

function bodyRequest(body: ReadableStream<Uint8Array>, extraHeaders: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body,
    duplex: "half",
  } as RequestInit;
}

test("oversized streamed JSON is cancelled at the exact 16 KiB bound", async () => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(OPERATION_BODY_MAX_BYTES + 1)); },
    cancel() { cancelled += 1; },
  });
  const result = await fixture.call("/api/v1/discovery/requests", bodyRequest(body));
  assert.equal(result.status, 413);
  assert.equal(result.json<{ error: { code: string } }>().error.code, "request_too_large");
  assert.equal(cancelled, 1, "the request reader is cancelled instead of buffering the remaining body");
});

test("chunked body without Content-Length is stopped when cumulative bytes cross 16 KiB", async () => {
  let pulls = 0;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) controller.enqueue(new Uint8Array(OPERATION_BODY_MAX_BYTES));
      else if (pulls === 2) controller.enqueue(new Uint8Array(1));
      else controller.enqueue(new Uint8Array(1));
    },
    cancel() { cancelled += 1; },
  }, { highWaterMark: 0 });
  const result = await fixture.call("/api/v1/discovery/requests", bodyRequest(body));
  assert.equal(result.status, 413);
  assert.equal(result.json<{ error: { code: string } }>().error.code, "request_too_large");
  assert.equal(pulls, 2, "the reader stops at the first byte beyond the limit rather than draining later chunks");
  assert.equal(cancelled, 1);
});

test("oversized declared Content-Length is refused and its body is cancelled before reading", async () => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("{}")); },
    cancel() { cancelled += 1; },
  });
  const result = await fixture.call("/api/v1/discovery/requests", bodyRequest(body, {
    "content-length": String(OPERATION_BODY_MAX_BYTES + 1),
  }));
  assert.equal(result.status, 413);
  assert.equal(cancelled, 1);
});

test("stalled streamed bodies are cancelled and terminate with a bounded timeout", { timeout: 10_000 }, async () => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled += 1; } });
  const result = await fixture.call("/api/v1/discovery/requests", bodyRequest(body));
  assert.equal(result.status, 408);
  assert.equal(result.json<{ error: { code: string } }>().error.code, "request_body_timeout");
  assert.equal(cancelled, 1, "the stalled client stream is cancelled on the five-second deadline");
});
