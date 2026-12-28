// Shared transport for the thin CLI and stdio adapter; API semantics remain in
// the Worker and both clients call the identical HTTP routes.
export type ClientFetch = typeof fetch;
export type ApiResponse = { status: number; data: unknown; headers: Headers };

export class ApiClientError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApiClientError";
  }
}

export function normalizeApiBase(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Base URL must be an absolute URL."); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Base URL must be HTTPS (HTTP is allowed only for localhost) and contain only an origin.");
  }
  return url.origin;
}

async function boundedBody(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new ApiClientError(response.status, "response_too_large", "API response exceeds the client limit.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ApiClientError(response.status, "response_too_large", "API response exceeds the client limit.");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export async function callApi(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  dependencies: { fetchImpl?: ClientFetch; maxResponseBytes?: number } = {},
): Promise<ApiResponse> {
  if (!path.startsWith("/api/v1/") && path !== "/llms.txt") throw new Error("Client route is outside the documented API.");
  const base = normalizeApiBase(baseUrl);
  const response = await (dependencies.fetchImpl ?? fetch)(`${base}${path}`, {
    ...init,
    redirect: "error",
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
  const body = await boundedBody(response, dependencies.maxResponseBytes ?? 1_000_000);
  let data: unknown;
  try { data = JSON.parse(body) as unknown; } catch { data = body; }
  if (!response.ok) {
    const record = data && typeof data === "object" ? data as { error?: { code?: string; message?: string } } : {};
    throw new ApiClientError(response.status, record.error?.code ?? "http_error", record.error?.message ?? `HTTP ${response.status}`);
  }
  return { status: response.status, data, headers: response.headers };
}
