// Web access for the benchmark: the judge's web_search and page_fetch (an MCP server on stdio), the pass-through
// in front of Exa for Pi and OpenCode, and a stand-in server for preflight. Link-only hosts are never opened.
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect, BlockList, isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const LINK_ONLY = JSON.parse(readFileSync(new URL("../../tests/fixtures/forbidden-hosts.json", import.meta.url), "utf8")).hosts;
const EXA_URL = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8")).servers.exa;
export const CHROME = join(homedir(), ".cache/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell");

/** The model provider or the web tools failed: the work is to be done again, not scored. */
export class ProviderError extends Error {}

/** The owner's own free key, if set. It goes to Exa in a header and nowhere else: not into a file, a log or an argument. */
const exaKey = () => process.env.EXA_API_KEY?.trim() || null;

export function linkOnlyHost(host) {
  const name = String(host).toLowerCase().replace(/\.+$/, "");
  return LINK_ONLY.some((banned) => name === banned || name.endsWith(`.${banned}`));
}

export function isLinkOnly(url) {
  try {
    return linkOnlyHost(new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`).hostname);
  } catch {
    return false;
  }
}

const local = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) local.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) {
  local.addSubnet(net, bits, "ipv6");
}

export function isLocalAddress(address) {
  const kind = isIP(address);
  return kind === 0 || local.check(address, kind === 4 ? "ipv4" : "ipv6");
}

/** The address to connect to, or null when the host may not be reached. */
export async function allowedAddress(host, resolve = (name) => lookup(name, { all: true })) {
  const name = host.replace(/^\[|\]$/g, "");
  if (linkOnlyHost(name)) return null;
  const addresses = isIP(name) ? [{ address: name }] : await resolve(name);
  return addresses.length && addresses.every((entry) => !isLocalAddress(entry.address)) ? addresses[0].address : null;
}

/** The browser's only way out: redirects, scripts and frames all pass here, so none reaches a banned or local host. */
export async function gate(refused = []) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      const address = url.protocol === "http:" && ["", "80"].includes(url.port) && await allowedAddress(url.hostname);
      if (!address) {
        refused.push(url.href);
        return res.writeHead(403).end("not permitted");
      }
      const headers = { ...req.headers, host: url.host };
      delete headers["proxy-connection"];
      const out = httpRequest({ host: address, port: 80, method: req.method, path: url.pathname + url.search, headers }, (back) => {
        res.writeHead(back.statusCode, back.headers);
        back.pipe(res);
      });
      out.on("error", () => res.destroy());
      req.pipe(out);
    } catch {
      res.writeHead(502).end();
    }
  });
  server.on("connect", async (req, socket, head) => {
    socket.on("error", () => {});
    try {
      const [, host, port] = /^(.*):(\d+)$/.exec(req.url);
      const address = port === "443" && await allowedAddress(host);
      if (!address) {
        refused.push(`https://${host}:${port}/`);
        return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      }
      const out = connect(443, address, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        out.write(head);
        out.pipe(socket);
        socket.pipe(out);
      });
      out.on("error", () => socket.destroy());
      socket.on("close", () => out.destroy());
    } catch {
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

/** This machine refuses Chrome's own sandbox, so bubblewrap is the sandbox: no home folder, only the browser and its profile. */
export function browserCommand(profile, proxyPort) {
  const dir = dirname(CHROME);
  return ["bwrap", "--die-with-parent", "--unshare-all", "--share-net", "--clearenv", "--setenv", "HOME", profile, "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--ro-bind", "/etc/fonts", "/etc/fonts",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", dir, dir, "--bind", profile, profile,
    CHROME, "--no-sandbox", ...chromeArgs(profile, proxyPort)];
}

export function chromeArgs(profile, proxyPort) {
  return [
    "--headless", "--remote-debugging-pipe", `--user-data-dir=${profile}`, `--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>",
    `--host-resolver-rules=${LINK_ONLY.flatMap((host) => [`MAP ${host} ~NOTFOUND`, `MAP *.${host} ~NOTFOUND`]).join(", ")}`,
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic", "--no-first-run", "--disable-extensions",
    "--disable-background-networking", "--disable-component-update", "--disable-gpu", "--mute-audio",
  ];
}

const PAGE_TEXT = `JSON.stringify({ url: location.href, title: document.title, text: document.body ? document.body.innerText : "",
  data: [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent).join("\\n") })`;
/** Only a guard against a page without end; no posting comes near it. */
const PAGE_LIMIT = 200_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Loads a page in a fresh headless Chrome and returns what a reader would see, or why it could not. */
export async function pageFetch(input, { timeoutMs = 45_000, command: browser = browserCommand } = {}) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, error: "not permitted" };
  }
  if (!["http:", "https:"].includes(url.protocol) || isLinkOnly(url.href) || (isIP(url.hostname.replace(/^\[|\]$/g, "")) && isLocalAddress(url.hostname.replace(/^\[|\]$/g, "")))
    || /(^|\.)localhost$/.test(url.hostname)) return { ok: false, error: "not permitted" };
  const refused = [];
  const proxy = await gate(refused);
  const profile = mkdtempSync(join(tmpdir(), "bench-chrome-"));
  const [command, ...args] = browser(profile, proxy.port);
  const chrome = spawn(command, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: true, env: { PATH: process.env.PATH } });
  const waiting = new Map();
  let status = null;
  let loaded = false;
  let banned = false;
  let buffer = "";
  let nextId = 0;
  let stopped = null;
  const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
    if (stopped) return fail(new Error(stopped));
    const id = ++nextId;
    waiting.set(id, { done, fail });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
  chrome.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    const parts = (buffer + chunk).split("\0");
    buffer = parts.pop();
    for (const message of parts.map((part) => JSON.parse(part))) {
      if (message.id) {
        const entry = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) entry?.fail(new Error(message.error.message));
        else entry?.done(message.result);
      } else if (message.method === "Page.loadEventFired") loaded = true;
      else if (message.method === "Network.requestWillBeSent" && message.params.type === "Document" && isLinkOnly(message.params.request.url)) banned = true;
      else if (message.method === "Network.responseReceived" && message.params.type === "Document") status ??= message.params.response.status;
    }
  });
  // Once stopped, later commands fail too: the limit is for the whole page, not for what was waiting when it ran out.
  const halt = (why) => {
    stopped ??= why;
    for (const entry of waiting.values()) entry.fail(new Error(stopped));
    waiting.clear();
  };
  chrome.on("exit", () => halt("the browser stopped"));
  chrome.on("error", () => halt("the browser stopped"));
  chrome.stdio[3].on("error", () => {});
  const timer = setTimeout(() => halt("timed out"), timeoutMs);
  try {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Network.enable", {}, sessionId);
    const moved = await send("Page.navigate", { url: url.href }, sessionId);
    if (moved.errorText) return { ok: false, error: banned || refused.some(isLinkOnly) ? "not permitted" : moved.errorText };
    for (let waited = 0; !loaded && !stopped && waited < 20_000; waited += 200) await sleep(200);
    // Job boards often draw the posting after the load event.
    let page = null;
    for (let i = 0; i < 6 && !stopped && (!page || page.text.length < 800); i += 1) {
      await sleep(1500);
      const value = await send("Runtime.evaluate", { expression: PAGE_TEXT, returnByValue: true }, sessionId).catch(() => null);
      if (value?.result?.value) page = JSON.parse(value.result.value);
    }
    if (stopped) return { ok: false, error: stopped };
    // A refusal from the gate arrives as a page of its own; it is not the site's text.
    if (banned || (page && (isLinkOnly(page.url) || refused.includes(page.url)))) return { ok: false, error: "not permitted" };
    if (!page || page.url.startsWith("chrome-error:")) return { ok: false, error: "the page did not load" };
    return { ok: true, finalUrl: page.url, status, title: page.title.slice(0, 300), text: page.text.slice(0, PAGE_LIMIT), data: page.data.slice(0, PAGE_LIMIT) };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    clearTimeout(timer);
    try { process.kill(-chrome.pid, "SIGKILL"); } catch {}
    proxy.close();
    await sleep(200);
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** A small MCP client over Streamable HTTP. */
export async function mcpHttp(url, { fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
  let session = null;
  let id = 0;
  const post = async (method, params, notify = false) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(session && { "mcp-session-id": session }) },
      body: JSON.stringify({ jsonrpc: "2.0", ...(!notify && { id: ++id }), method, ...(params && { params }) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    session = response.headers.get("mcp-session-id") ?? session;
    const text = await response.text();
    if (!response.ok) throw new ProviderError(`HTTP ${response.status} from ${new URL(url).host}`);
    if (notify) return null;
    const message = parseRpc(text);
    if (!message || message.error) throw new Error(`MCP ${method} failed: ${message?.error?.message ?? "no answer"}`);
    return message.result;
  };
  await post("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
  await post("notifications/initialized", undefined, true);
  return {
    list: async () => (await post("tools/list")).tools,
    call: (name, args) => post("tools/call", { name, arguments: args }),
  };
}

export function parseRpc(text) {
  if (text.trimStart().startsWith("{")) return JSON.parse(text);
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const message = JSON.parse(line.slice(5));
    if ("result" in message || "error" in message) return message;
  }
  return null;
}

export const rateLimited = (result) => Boolean(result?._meta?.["ai.exa/rateLimited"])
  || (Boolean(result?.isError) && /rate limit|\b429\b|\b5\d\d\b|quota|unauthorized/i.test(JSON.stringify(result.content)));

/** Drops every result, of a search or a fetch, whose reported address is on a link-only site. */
export function withoutResults(text) {
  const lines = text.split("\n");
  const results = [];
  lines.forEach((line, i) => {
    const url = /^\s*URL:\s*(\S+)/i.exec(line)?.[1];
    if (!url) return;
    // A result starts at the heading lines above its address.
    let from = i;
    for (let k = i - 1; k >= 0 && /^(#{1,6} |[A-Z][\w ]{0,20}:|\s*$)/.test(lines[k]); k -= 1) if (lines[k].trim()) from = k;
    results.push({ from, url });
  });
  const banned = new Set();
  results.forEach(({ from, url }, n) => {
    if (isLinkOnly(url)) for (let i = from; i < (results[n + 1]?.from ?? lines.length); i += 1) banned.add(i);
  });
  return lines.filter((_, i) => !banned.has(i)).join("\n");
}

/** For a search: those results, and any other line that points at such a site. */
export function withoutLinkOnly(text) {
  return withoutResults(text).split("\n").filter((line) => !(line.match(/https?:\/\/[^\s)\]"'>]+/g) ?? []).some(isLinkOnly)).join("\n");
}

export async function webSearch(query, options = {}) {
  const client = await mcpHttp(options.url ?? EXA_URL, options);
  const result = await client.call("web_search_exa", { query, objective: query.slice(0, 4000), numResults: 10 });
  if (rateLimited(result)) throw new ProviderError("web search is rate limited");
  const text = (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
  if (result.isError) throw new Error(text.slice(0, 300));
  return withoutLinkOnly(text);
}

export const JUDGE_TOOLS = [
  { name: "web_search", description: "Search the web. Returns titles, addresses and extracts.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
  { name: "page_fetch", description: "Open one web page in a browser and return its text.",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false } },
].map((tool) => ({ ...tool, annotations: { readOnlyHint: true } }));

/** The words of a page, which a quote has to be found in. */
export const pageBody = (page) => (page?.ok ? `${page.title}\n\n${page.text}${page.data ? `\n\nStructured data on the page:\n${page.data}` : ""}` : "");
export const pageText = (page) => (page.ok ? `Address: ${page.finalUrl}\nHTTP status: ${page.status}\nPage title: ${pageBody(page)}` : page.error);

export async function judgeCall(name, args, deps = { webSearch, pageFetch }) {
  if (name === "web_search") {
    try {
      return { text: await deps.webSearch(String(args.query)), log: { ok: true } };
    } catch (error) {
      return { text: "web search failed", isError: true, log: { ok: false, provider: error instanceof ProviderError, error: error.message } };
    }
  }
  if (name !== "page_fetch") return { text: "no such tool", isError: true, log: { ok: false } };
  const page = await deps.pageFetch(String(args.url));
  return { text: pageText(page), isError: !page.ok, log: { ok: page.ok, finalUrl: page.finalUrl, status: page.status, error: page.error, ...(page.ok && { text: pageBody(page) }) } };
}

function serveStdio(logFile, searchUrl) {
  // Searches go through the runner's pass-through, which alone holds the key.
  const deps = { webSearch: (query) => webSearch(query, searchUrl ? { url: searchUrl } : {}), pageFetch };
  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: process.stdin }).on("line", async (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const { id, method, params = {} } = message;
    if (id === undefined) return;
    const answer = (result) => write({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return answer({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "bench", version: "1" } });
    if (method === "ping") return answer({});
    if (method === "tools/list") return answer({ tools: JUDGE_TOOLS });
    if (method !== "tools/call") return write({ jsonrpc: "2.0", id, error: { code: -32601, message: "no such method" } });
    const done = await judgeCall(params.name, params.arguments ?? {}, deps);
    if (logFile) appendFileSync(logFile, `${JSON.stringify({ tool: params.name, args: params.arguments, ...done.log })}\n`);
    answer({ content: [{ type: "text", text: done.text }], ...(done.isError && { isError: true }) });
  });
}

const readAll = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};

async function listen(handler) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
      await handler(await readAll(req), req, res);
    } catch {
      res.writeHead(502).end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The pass-through in front of Exa: link-only addresses are refused, and Exa's own failures are noted. */
export async function exaProxy({ upstream = EXA_URL, fetchImpl = fetch, note = () => {}, key = exaKey() } = {}) {
  return listen(async (body, req, res) => {
    const message = JSON.parse(body);
    const refused = [];
    if (message.method === "tools/call" && message.params?.name === "web_fetch_exa") {
      const urls = [message.params.arguments?.urls ?? []].flat();
      const kept = urls.filter((url) => !isLinkOnly(String(url)));
      refused.push(...urls.filter((url) => isLinkOnly(String(url))));
      if (refused.length && !kept.length) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "not permitted" }], isError: true } }));
      }
      if (refused.length) message.params.arguments.urls = kept;
    }
    const headers = {};
    for (const name of ["content-type", "accept", "mcp-session-id", "mcp-protocol-version"]) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    if (key) headers["x-api-key"] = key;
    // A failure here is answered with a bare 502: an error text could quote the header.
    const back = await fetchImpl(upstream, { method: "POST", headers, body: JSON.stringify(message), signal: AbortSignal.timeout(90_000) });
    let text = await back.text();
    if (key) text = text.replaceAll(key, "[key]");
    const reply = back.ok && text ? parseRpc(text) : null;
    const result = reply?.result;
    // A fetched site's own 429 or 5xx is that site failing, not Exa: it counts as it happened.
    const limited = message.params?.name === "web_fetch_exa"
      ? Boolean(result?._meta?.["ai.exa/rateLimited"]) || (result?.isError && /Exa's free MCP rate limit/i.test(JSON.stringify(result.content))) : rateLimited(result);
    if (!back.ok) note({ status: back.status });
    else if (limited) note({ status: 429 });
    if (message.method === "tools/call" && Array.isArray(result?.content)) {
      let changed = refused.length > 0;
      for (const part of result.content.filter((p) => p.type === "text")) {
        const kept = withoutResults(part.text);
        if (kept === part.text) continue;
        part.text = kept.trim() ? kept : "not permitted: the only result was on a link-only site";
        changed = true;
      }
      if ((JSON.stringify(result.structuredContent ?? null).match(/https?:\/\/[^\s)\]"'>\\]+/g) ?? []).some(isLinkOnly)) {
        delete result.structuredContent;
        changed = true;
      }
      if (refused.length) result.content.push({ type: "text", text: `not permitted: ${refused.join(" ")}` });
      if (changed) text = back.headers.get("content-type")?.includes("json") ? JSON.stringify(reply) : `event: message\ndata: ${JSON.stringify(reply)}\n\n`;
    }
    const out = { "content-type": back.headers.get("content-type") ?? "application/json" };
    if (back.headers.get("mcp-session-id")) out["mcp-session-id"] = back.headers.get("mcp-session-id");
    res.writeHead(back.status, out);
    res.end(text);
  });
}

/** An MCP server that only records calls: preflight points a client at it so nothing is sent to the real one. */
export async function standIn(tools) {
  const calls = [];
  const server = await listen(async (body, req, res) => {
    const { id, method, params = {} } = JSON.parse(body);
    if (id === undefined) return res.writeHead(202).end();
    if (method === "tools/call") calls.push(params.name);
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } }
      : method === "tools/list" ? { tools }
      : { content: [{ type: "text", text: "stand-in" }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  return { ...server, calls };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [mode, logFile, searchUrl] = process.argv.slice(2);
  if (mode !== "stdio") {
    console.error("usage: web-proxy.mjs stdio [log file] [search address]");
    process.exit(2);
  }
  serveStdio(logFile, searchUrl);
}
