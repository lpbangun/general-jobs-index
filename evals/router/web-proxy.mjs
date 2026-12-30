// Web access for the benchmark: the judge's web_search and page_fetch (an MCP server on stdio). Link-only hosts are
// never opened, and no search service is given a key.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect, BlockList, isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const LINK_ONLY = JSON.parse(readFileSync(new URL("../../tests/fixtures/forbidden-hosts.json", import.meta.url), "utf8")).hosts;
const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
/** What a judge's search is run with; the judge's server is given its run's own. */
export const searchSettings = (settings) => ({ urls: { parallel: settings.judge.search, exa: settings.servers.exa }, gapSeconds: settings.judge.searchGapSeconds,
  retrySeconds: settings.judge.searchRetrySeconds, maxWaitSeconds: settings.judge.searchMaxWaitSeconds });
/** One for the whole machine: every judging process takes its search's start time from it. */
export const PACE_FILE = join(tmpdir(), "us-jobs-router-search-pace");
/** Parallel counts its free limit by this id, so every judging process sends the one kept here (dist-router/ is ignored). */
export const SESSION_FILE = new URL("../../dist-router/parallel-session-id", import.meta.url).pathname;
export const CHROME = join(homedir(), ".cache/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell");

/** The model provider or the web tools failed: the work is to be done again, not scored. */
export class ProviderError extends Error {}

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
export async function gate(refused = [], { request = httpRequest, addressOf = allowedAddress } = {}) {
  // What is still open to the outside: none of it outlives the page, however long a server keeps sending.
  const outgoing = new Set();
  let closed = false;
  const track = (out) => outgoing.add(out) && out.on("close", () => outgoing.delete(out));
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      const address = url.protocol === "http:" && ["", "80"].includes(url.port) && await addressOf(url.hostname);
      if (closed) return res.destroy();
      if (!address) {
        refused.push(url.href);
        return res.writeHead(403).end("not permitted");
      }
      const headers = { ...req.headers, host: url.host };
      delete headers["proxy-connection"];
      const out = request({ host: address, port: 80, method: req.method, path: url.pathname + url.search, headers }, (back) => {
        res.writeHead(back.statusCode, back.headers);
        back.on("error", () => res.destroy());
        back.pipe(res);
      });
      track(out);
      out.on("error", () => res.destroy());
      res.on("close", () => out.destroy());
      req.pipe(out);
    } catch {
      res.writeHead(502).end();
    }
  });
  server.on("connect", async (req, socket, head) => {
    socket.on("error", () => {});
    try {
      const [, host, port] = /^(.*):(\d+)$/.exec(req.url);
      const address = port === "443" && await addressOf(host);
      if (closed) return socket.destroy();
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
      track(out);
      out.on("error", () => socket.destroy());
      socket.on("close", () => out.destroy());
    } catch {
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { port: server.address().port, close: () => { closed = true; server.closeAllConnections(); server.close(); outgoing.forEach((out) => out.destroy()); } };
}

/** This machine refuses Chrome's own sandbox, so bubblewrap is the sandbox: no home folder, only the browser and its profile. */
export function browserCommand(profile, proxyPort, program = CHROME) {
  const dir = dirname(program);
  return ["bwrap", "--die-with-parent", "--unshare-all", "--share-net", "--clearenv", "--setenv", "HOME", profile, "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--ro-bind", "/etc/fonts", "/etc/fonts",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", dir, dir, "--bind", profile, profile,
    program, "--no-sandbox", ...chromeArgs(profile, proxyPort)];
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

/** A page opened once, and once more if our own browser did not come up: `broken` then says that no site is to blame. */
export async function pageFetch(input, options = {}) {
  const page = await openPage(input, options);
  return page.broken ? openPage(input, options) : page;
}

/** Loads a page in a fresh headless Chrome and returns what a reader would see, or why it could not. */
async function openPage(input, { timeoutMs = 45_000, chrome: program = CHROME, command: browser = (profile, port) => browserCommand(profile, port, program) } = {}) {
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
  let target = null;
  // The page itself, not a frame in it: a frame on a link-only site is refused by the gate and leaves the employer's page as it is.
  const ofPage = (message) => message.params.type === "Document" && message.params.frameId === target;
  let buffer = "";
  let nextId = 0;
  let stopped = null;
  let up = false;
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
      else if (message.method === "Network.requestWillBeSent" && ofPage(message) && isLinkOnly(message.params.request.url)) banned = true;
      else if (message.method === "Network.responseReceived" && ofPage(message)) status ??= message.params.response.status;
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
    up = true;
    // A page's main frame has the id of its target.
    target = targetId;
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
    return { ok: false, error: error.message, ...(!up && { broken: true }) };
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
    if (!response.ok) {
      const header = response.headers.get("retry-after");
      // Seconds, or the time at which to ask again.
      const at = Date.parse(header ?? "");
      const after = !header || /^\s*\d+\s*$/.test(header) || Number.isNaN(at) ? header : Math.max(0, Math.ceil((at - Date.now()) / 1000));
      throw new ProviderError(`HTTP ${response.status} from ${new URL(url).host}${after ? ` (retry after ${after} s)` : ""}: ${text.slice(0, 300)}`);
    }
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

/** How a search service says that its free limit is reached. */
const LIMITED = /\b429\b|rate.?limit|too many requests|quota|(usage|free( tier| usage)?) limit/i;

const textOf = (result) => (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");

/** What a service says of a query it will never take: asking again changes nothing, and it is no outage. */
const BAD_QUERY = /(?=[\s\S]*\b(quer(y|ies)|search_queries|objective|arguments?|param(eter)?s?|input)\b)(?=[\s\S]*(invalid|validation|too long|at most|must be|malformed))(?![\s\S]*(auth|credential|sign.?in|log.?in|api.?key|token|session))/i;

/** One call of one service: the query, what the protocol needs, and for Parallel our one session id. */
async function callTool(url, name, args, { before, ...options }) {
  const server = await mcpHttp(url, options);
  // After the greeting, so that what is spaced is the query itself.
  await before?.();
  const result = await server.call(name, args);
  const limited = Boolean(result?._meta?.["ai.exa/rateLimited"]);
  if (limited || result?.isError) {
    const said = textOf(result).slice(0, 300);
    if (limited) throw new ProviderError(`rate limit: ${said}`);
    throw new (/\b5\d\d\b|unauthorized/i.test(said) ? ProviderError : Error)(said);
  }
  return result;
}

async function parallelSearch(query, url, options) {
  const { sessionFile, ...http } = options;
  const result = await callTool(url, "web_search", { objective: query, search_queries: [query], session_id: await sessionId(sessionFile) }, http);
  let results = null;
  try {
    ({ results } = result.structuredContent ?? JSON.parse(textOf(result)));
  } catch {}
  // Not the list it promises: a refusal in plain words ends up here.
  if (!Array.isArray(results)) throw new ProviderError(`no results list: ${textOf(result).slice(0, 300)}`);
  return results.filter((r) => !isLinkOnly(String(r.url)))
    .map((r) => [`Title: ${r.title ?? ""}`, `URL: ${r.url}`, r.publish_date && `Published: ${r.publish_date}`, ...(r.excerpts ?? [])].filter(Boolean).join("\n")).join("\n\n");
}

const exaSearch = async (query, url, options) => textOf(await callTool(url, "web_search_exa", { query, objective: query.slice(0, 4000), numResults: 10 }, options));

const CLOCK = { now: () => Date.now(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };
/** A lock is held only to read and write one number, so an older one was left by a process that died. */
const STALE_LOCK_MS = 10_000;

/** Runs `work` while no other process does the same under this lock. */
async function locked(lock, work) {
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const made = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (made !== undefined && Date.now() - made > STALE_LOCK_MS) rmSync(lock, { force: true });
      else await CLOCK.sleep(20);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Written whole or not at all: a kill never leaves half a number or id. */
const replaceFile = (file, text) => {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
};

/** Waits until `gapMs` after the last start and takes that turn. The turn is taken only when it is due, so late sleepers never go together. */
export async function paceSearch(file, gapMs, clock = CLOCK) {
  for (;;) {
    const wait = await locked(`${file}.lock`, () => {
      const now = clock.now();
      let last = -Infinity;
      try { last = Number(readFileSync(file, "utf8")) || -Infinity; } catch {}
      // A start in the future is a wrong clock or file.
      if (last <= now && last + gapMs > now) return last + gapMs - now;
      replaceFile(file, String(now));
      return 0;
    });
    if (!wait) return;
    await clock.sleep(wait);
  }
}

/** The one random id, made only when the file is missing or does not hold one. It says nothing about who we are. */
export async function sessionId(file = SESSION_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  return locked(`${file}.lock`, () => {
    let kept = "";
    try { kept = readFileSync(file, "utf8").trim(); } catch {}
    if (/^[0-9a-f]{32}$/.test(kept)) return kept;
    const made = randomBytes(16).toString("hex");
    replaceFile(file, made);
    return made;
  });
}

/** The wait a refusal asks for, in seconds; 0 when it names none. */
function statedWait(text) {
  const found = /(?:retry[- ]?after|try again in|retry in|wait|resets? in)\D{0,10}?(\d+)\s*(m(?:in(?:ute)?s?)?\b)?/i.exec(text);
  return found ? Number(found[1]) * (found[2] ? 60 : 1) : 0;
}

const SERVICES = { parallel: parallelSearch, exa: exaSearch };

/**
 * Parallel's public server. A refusal for its free limit is waited out there, then the same query goes once to
 * Exa's public one. Searches start apart from each other across the machine. Answers
 * {text, service, refused, refusals, waitedSeconds}; a failure carries all but the text.
 */
export async function webSearch(query, { urls, gapSeconds, retrySeconds, maxWaitSeconds, paceFile = PACE_FILE, clock = CLOCK, ...options } = searchSettings(config)) {
  const refused = [];
  const refusals = [];
  let failures = 0;
  let waited = 0;
  const report = () => ({ service, refused, refusals, waitedSeconds: Math.round(waited / 1000) });
  let service = "parallel";
  for (;;) {
    try {
      const before = async () => {
        const from = clock.now();
        await paceSearch(paceFile, gapSeconds * 1000, clock);
        waited += clock.now() - from;
      };
      // Awaited before the report is made: the wait is part of it.
      const text = withoutLinkOnly(await SERVICES[service](query, urls[service], { ...options, before }));
      return { text, ...report() };
    } catch (error) {
      const limit = LIMITED.test(error.message);
      if (limit) {
        refused.push(service);
        refusals.push(error.message.slice(0, 500));
      }
      if (!limit && !/\bHTTP (401|403|5\d\d)\b/.test(error.message) && BAD_QUERY.test(error.message)) throw Object.assign(new Error(error.message), report());
      failures += 1;
      if (service === "parallel") {
        const retry = retrySeconds[failures - 1];
        if (retry === undefined) service = "exa";
        else {
          const pause = Math.max(retry, Math.min(statedWait(error.message), maxWaitSeconds)) * 1000;
          await clock.sleep(pause);
          waited += pause;
        }
        continue;
      }
      // Refused, unreachable, signed out or broken: no fault of the job that was being judged.
      throw Object.assign(new ProviderError(error.message), report());
    }
  }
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

export const NO_MORE_SEARCHES = "no more searches for this job: answer from the pages you have";

/** Pieces of at most `max` bytes of UTF-8, which put together are the text again; no character is cut. */
export function splitBytes(text, max) {
  const pieces = [];
  let from = 0, at = 0, size = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > max && at > from) {
      pieces.push(text.slice(from, at));
      [from, size] = [at, 0];
    }
    at += char.length;
    size += bytes;
  }
  pieces.push(text.slice(from));
  return pieces;
}

const MORE = /^more:(\d+)\/(\d+)$/;
/** Room for the line under a part that says how to ask for the next one. */
const NOTE_BYTES = 240;

/** Part `at` (from 1) of a long answer as the judge is given it, with its share of the words of a page. */
function partOf(deps, id, at) {
  const long = deps.parts.get(id);
  const total = long.pieces.length;
  const note = at < total ? `The rest is not shown yet: call page_fetch with url "more:${id}/${at + 1}". It loads nothing new and costs no search.${long.log ? " Read every part before you answer from this page or say what it does not say." : ""}` : "This is the end.";
  long.served = Math.max(long.served, at);
  const from = long.pieces.slice(0, at - 1).join("").length;
  // The lines above a page's own words (address and status) are not part of what a quote may be taken from.
  const text = long.log && long.pieces[at - 1].slice(Math.max(0, long.head - from));
  return { text: `${long.pieces[at - 1]}\n\n[Part ${at} of ${total}. ${note}]`, log: { ...(long.log ?? { ok: true }), part: at, parts: total, ...(long.log && { load: long.load, text, ...(at === 1 && !long.kept && { whole: long.whole }) }) } };
}

/**
 * `deps.answerBytes`, when set, is the longest answer the judge's client passes on to its model: a longer one is given
 * in parts, kept here, so that asking for the next one loads no page and makes no search.
 */
function inParts(deps, done) {
  if (!deps.answerBytes || Buffer.byteLength(done.text) <= deps.answerBytes) return done;
  deps.parts ??= new Map();
  const id = deps.parts.size + 1;
  const { text: body, ...log } = done.log;
  deps.parts.set(id, { pieces: splitBytes(done.text, deps.answerBytes - NOTE_BYTES), served: 0, load: `${process.pid}-${id}`,
    ...(body !== undefined && { log, head: done.text.length - body.length, whole: body }) });
  // The first part's record also keeps all the page's words, once and apart from what the judge was shown.
  const first = partOf(deps, id, 1);
  deps.parts.get(id).kept = true;
  // A search's own record stays on the call that made it.
  return { ...done, text: first.text, log: body === undefined ? { ...done.log, part: 1, parts: first.log.parts } : first.log };
}

/** `deps.left`, when set, is how many searches this job still has; reaching it is no failure. */
export async function judgeCall(name, args, deps = { webSearch, pageFetch }) {
  const more = name === "page_fetch" && deps.answerBytes && MORE.exec(String(args.url));
  if (more) {
    const [id, at] = [Number(more[1]), Number(more[2])];
    const long = deps.parts?.get(id);
    // In order, so that the text opened has no gap.
    if (!long || at < 1 || at > long.pieces.length || at > long.served + 1) return { text: "no such part", isError: true, log: { ok: false } };
    return partOf(deps, id, at);
  }
  if (name === "web_search") {
    if (deps.left !== undefined && (deps.left -= 1) < 0) return { text: NO_MORE_SEARCHES, log: { ok: false, capped: true } };
    try {
      const { text, ...how } = await deps.webSearch(String(args.query));
      return inParts(deps, { text, log: { ok: true, ...how } });
    } catch (error) {
      const { service, refused, refusals, waitedSeconds } = error;
      return { text: "web search failed", isError: true, log: { ok: false, provider: error instanceof ProviderError, error: error.message, service, refused, refusals, waitedSeconds } };
    }
  }
  if (name !== "page_fetch") return { text: "no such tool", isError: true, log: { ok: false } };
  const page = await deps.pageFetch(String(args.url));
  return inParts(deps, { text: pageText(page), isError: !page.ok, log: { ok: page.ok, finalUrl: page.finalUrl, status: page.status, error: page.error, ...(page.broken && { provider: true }), ...(page.ok && { text: pageBody(page) }) } });
}

/** One tool call with its log: the input is written down before anything is sent, the outcome after. */
export async function loggedCall(logFile, n, name, args, deps) {
  const write = (more) => logFile && appendFileSync(logFile, `${JSON.stringify({ n, tool: name, args, ...more })}\n`);
  write({ unfinished: true });
  const done = await judgeCall(name, args, deps);
  write(done.log);
  return done;
}

function serveStdio(logFile, given) {
  // The client may start this with another HOME, so where the browser is comes from the caller.
  const { searches, chrome, answerBytes, ...settings } = given ? JSON.parse(given) : searchSettings(config);
  const deps = { webSearch: (query) => webSearch(query, settings), pageFetch: (url) => pageFetch(url, { chrome }), left: searches, answerBytes };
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
    const done = await loggedCall(logFile, `${process.pid}-${id}`, params.name, params.arguments ?? {}, deps);
    answer({ content: [{ type: "text", text: done.text }], ...(done.isError && { isError: true }) });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [mode, logFile, settings] = process.argv.slice(2);
  if (mode !== "stdio") {
    console.error("usage: web-proxy.mjs stdio [log file] [search settings as JSON]");
    process.exit(2);
  }
  serveStdio(logFile, settings);
}
