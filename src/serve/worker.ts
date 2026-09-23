// Scaffold placeholder for the read API (the serve feature replaces this file).
// Requests are answered from the D1 binding only — no network calls happen here.
//
// Type note: tsconfig enables `types: ["node"]`, so the ambient `Request`/`Response` are Node's
// (undici) shapes and Cloudflare runtime types are imported explicitly where needed. The default
// export is therefore typed structurally instead of with `ExportedHandler`, whose handler type
// expects workerd's own `Response` class.
const notImplemented = (): Response =>
  new Response(
    JSON.stringify({
      error: {
        code: "not_implemented",
        message: "The read API is not implemented yet; this Worker is a scaffold placeholder.",
      },
      schema_version: "gji.v1",
    }),
    {
      status: 501,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );

const handler = (_request: Request, _env: Cloudflare.Env): Response => notImplemented();

export default { fetch: handler };
