// The benchmark runner: preflight, the arms, the 10-minute stop, reruns, saved attempts, the log check.
// It prints ids, codes and counts only, so the same output is safe for people nobody may read about.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { isLinkOnly, LINK_ONLY, mcpHttp } from "./web-proxy.mjs";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, "../..");
export const TUNING_FILE = join(REPO, "evals/personas/personas.json");
export const loadConfig = () => JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
const sha = (text) => createHash("sha256").update(text).digest("hex");
export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
export const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
};
export const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// Text as compared

/** Without accents: letters and their marks apart, the marks dropped, lower case. */
export const fold = (value) => String(value ?? "").normalize("NFKD").toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "");

/**
 * The one key for an employer, a place, a title or a word: folded, apostrophes dropped, and every run of anything
 * but letters and digits of any script one space. `signs` keeps the "+" and "#" that follow a letter, as in C++ and C#.
 */
export function textKey(value, { signs = false } = {}) {
  let text = fold(value).replace(/['\u2018\u2019\u02bc]/g, "");
  if (signs) text = text.replace(/(?<!\p{L})[+#]+|[+#]+(?=\p{L})/gu, (found, at) => (at && /[+#]/.test(text[at - 1]) ? found : " "));
  return text.replace(signs ? /[^\p{L}\p{N}+#]+/gu : /[^\p{L}\p{N}]+/gu, " ").trim();
}

// People

/** Any file but the tuning one counts as held out, and is not even opened without the flag. */
export function guardPeopleFile(file, { frozen, summary, sha256 }) {
  const tuning = existsSync(file) && realpathSync(file) === realpathSync(TUNING_FILE);
  if (tuning) return { heldOut: false };
  if (!frozen || !summary) {
    throw new Error("This is not the tuning file. It runs only with --frozen and --summary, once the summary version and all settings are frozen.");
  }
  // Hashed, never parsed: the frozen set is the only one that may be opened.
  if (!sha256 || sha(readFileSync(file)) !== sha256) throw new Error("This is not the frozen held-out file: its hash differs from the one in config.json.");
  return { heldOut: true };
}

/** The resume the agent and the judge see: empty for people who only make a request, whatever files exist. */
export function effectiveResume(person, dir) {
  if (person.input === "request" || !person.resume) return "";
  return readFileSync(resolve(dir, person.resume), "utf8").trim();
}

export function loadPeople(file) {
  let list;
  try {
    list = readJson(file);
  } catch {
    throw new Error("The people file could not be read as JSON.");
  }
  return list.map((person) => ({ ...person, effectiveResume: effectiveResume(person, dirname(resolve(file))) }));
}

export function buildPrompt(config, person, reference, arm, skill) {
  const values = { "{reference time} UTC": `${reference.replace("T", " ").replace("Z", "")} UTC`, "{request}": person.request, "{resume or 'none'}": person.effectiveResume || "none" };
  const prompt = config.prompt.replace(/\{reference time\} UTC|\{request\}|\{resume or 'none'\}/g, (key) => values[key]);
  return arm === "skill" || armKind(arm) === "router" ? `${prompt}\n\n${skill.trim()}\n` : prompt;
}

// Tools

const WEB_SERVER = "builtin";

/** The choice of the employer summary: two arms of one run, each with its own index, and nothing else apart. */
export const SUMMARY_ARMS = ["router-a", "router-b"];
/** To the agent both are the router: the same server and tool names, prompt and skill. */
export const armKind = (arm) => (SUMMARY_ARMS.includes(arm) ? "router" : arm);
export const armMcpServers = (arm) => (["router", "workfinds"].includes(armKind(arm)) ? [armKind(arm)] : []);
/** The run's own copy of an arm's index. */
export const indexName = (arm) => (SUMMARY_ARMS.includes(arm) ? `index-${arm.slice(-1)}` : "index");

/** The exact (server, tool) pairs an arm may use. */
export function allowedPairs(config, arm) {
  return [...config.tools.claudeWeb.map((tool) => `${WEB_SERVER}/${tool}`), ...armMcpServers(arm).flatMap((server) => config.tools[server].map((tool) => `${server}/${tool}`))];
}

/** Claude and Pi join server and tool names the same way; this takes them apart again. */
export function toolPair(name) {
  const found = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  return found ? `${found[1]}/${found[2]}` : `${WEB_SERVER}/${name}`;
}

export const nativeName = (pair) => {
  const [server, tool] = pair.split("/");
  return server === WEB_SERVER ? tool : `mcp__${server}__${tool}`;
};

/** Both lists, in any order, with nothing missing, extra or doubled. */
export function sameList(actual, expected) {
  const a = [...actual].sort();
  const e = [...expected].sort();
  return a.length === e.length && a.every((value, i) => value === e[i]);
}

export function advertisedExpected(config, server) {
  return server === "workfinds" ? [...config.tools.workfinds, config.tools.workfindsBlocked] : config.tools[server];
}

// Processes

const live = new Set();
export function killGroup(pid) {
  try { process.kill(-pid, "SIGKILL"); } catch {}
}
export const killAll = () => { for (const pid of live) killGroup(pid); };

/** Runs a command in its own process group and kills the whole group when the time is up. */
export function runProcess({ command, args, cwd, env, input = "", timeoutMs, outFile, errFile, onLine }) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    if (child.pid) live.add(child.pid);
    let stdout = "";
    let stderr = "";
    let partial = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(child.pid); }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (outFile) appendFileSync(outFile, chunk);
      if (!onLine) return;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      for (const line of lines) if (onLine(line)) killGroup(child.pid);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-20_000);
      if (errFile) appendFileSync(errFile, chunk);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    let exited = null;
    const finish = (code, signal) => {
      clearTimeout(timer);
      killGroup(child.pid);
      live.delete(child.pid);
      done({ code, signal, stdout, stderr, timedOut, startedAt: started, endedAt: Date.now() });
    };
    child.on("error", (error) => { stderr += error.message; finish(null, null); });
    // A grandchild may keep a pipe open after the client has gone, so the exit also ends the wait.
    child.on("exit", (code, signal) => { exited = setTimeout(() => finish(code, signal), 3000); });
    child.on("close", (code, signal) => { clearTimeout(exited); finish(code, signal); });
  });
}

// Clients. Each starts from an empty folder of its own, with none of the owner's settings, memory or connectors.

const baseEnv = (home) => ({ HOME: home, PATH: process.env.PATH, LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb", USER: process.env.USER ?? "bench" });

function goKey() {
  return readJson(join(homedir(), ".pi/agent/auth.json"))["opencode-go"].key;
}

/**
 * The command for one client run: Claude for the arms and the second judge of other runs, Pi for that of Claude's. `mcp` maps server names to {url} or {command, args}; `allowed` and `blocked`
 * are (server/tool) pairs; `web` gives Claude its built-in web tools.
 */
export function clientCommand(client, { config, dir, model, mcp, allowed, blocked = [], web = true }) {
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  if (client === "claude") {
    const file = join(dir, "mcp.json");
    writeJson(file, { mcpServers: Object.fromEntries(Object.entries(mcp).map(([name, s]) => [name, s.url ? { type: "http", url: s.url } : { type: "stdio", ...s }])) });
    const denied = [...(web ? LINK_ONLY.flatMap((h) => [h, `www.${h}`, `*.${h}`]).map((h) => `WebFetch(domain:${h})`) : []), ...blocked.map((pair) => nativeName(pair))];
    return {
      command: "claude",
      args: ["-p", "--model", model ?? config.claude.model, "--setting-sources", "", "--strict-mcp-config", "--mcp-config", file,
        "--tools", web ? config.tools.claudeWeb.join(",") : "", ...(allowed.length ? ["--allowedTools", allowed.map((pair) => nativeName(pair)).join(",")] : []),
        ...(denied.length ? ["--disallowedTools", ...denied] : []), "--disable-slash-commands", "--no-session-persistence", "--no-chrome",
        "--output-format", "stream-json", "--verbose"],
      cwd: work,
      env: { ...baseEnv(homedir()), ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false", DISABLE_AUTOUPDATER: "1" },
    };
  }
  if (client === "pi") {
    const agent = join(dir, "agent");
    writeJson(join(agent, "mcp.json"), { mcpServers: Object.fromEntries(Object.entries(mcp).map(([name, s]) => [name, { ...s, exposure: "direct" }])) });
    return {
      command: join(homedir(), ".local/bin/pi"),
      // --no-extensions also turns off Pi's own MCP support, so that one built-in is named again.
      args: ["-p", "--agent-dir", agent, "--no-extensions", "-e", "builtin:mcp", "--no-builtin-tools", "--no-skills", "--no-context-files",
        ...(allowed.length ? [] : ["--no-tools"]), "--no-prompt-templates", "--no-themes", "--no-approve", "--mode", "json", "--model", model ?? config.pi.model, "--thinking", config.pi.thinking,
        // Pi's MCP support adds three resource tools of its own, which the table does not have.
        "--exclude-tools", ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", ...blocked.map((pair) => nativeName(pair))].join(",")],
      cwd: work,
      env: { ...baseEnv(dir), OPENCODE_API_KEY: goKey() },
    };
  }
  throw new Error(`No command for the client ${client}.`);
}
// Client output

const lines = (text) => text.split("\n").flatMap((line) => {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? [value] : [];
  } catch {
    return [];
  }
});

const PROVIDER_TEXT = /\b(429|5\d\d|401)\b|rate.?limit|too many requests|quota|usage limit|overloaded|unauthori[sz]ed|authentication|sign.?in|log ?in|oauth|insufficient/i;
const LIMIT_TEXT = /usage limit|hit your .{0,20}limit|limit (reached|will reset)|out of (extra )?usage|monthly limit|weekly limit/i;

/** When a limit message says it lifts, if it says. */
function resumeFrom(text) {
  const epoch = /limit reached\|(\d{10})/i.exec(text);
  if (epoch) return isoSeconds(Number(epoch[1]) * 1000);
  return /resets?( at)? ([^.\n"]{2,40})/i.exec(text)?.[2]?.trim() ?? null;
}

const tokens = (input = 0, output = 0, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const addTokens = (a, b) => tokens(a.input + b.input, a.output + b.output, a.cacheRead + b.cacheRead, a.cacheWrite + b.cacheWrite);
export const totalTokens = (u) => u.input + u.output + u.cacheRead + u.cacheWrite;
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n"));

export function parseStream(client, stdout) {
  const out = { init: null, toolCalls: [], final: null, usage: tokens(), firstAnswer: false, providerErrors: [], usageLimit: null, ended: false };
  const calls = new Map();
  const fail = (text) => {
    if (LIMIT_TEXT.test(text)) out.usageLimit ??= { resumeAt: resumeFrom(text) };
    out.providerErrors.push(text.slice(0, 300));
  };
  const call = (id, name, args) => {
    const entry = { id, name, pair: toolPair(name), args, isError: null, result: "" };
    calls.set(id, entry);
    out.toolCalls.push(entry);
    return entry;
  };
  const byMessage = new Map();
  let lastText = null;
  let stopped = false;
  for (const event of lines(stdout)) {
    if (client === "claude") {
      if (event.type === "system" && event.subtype === "init") out.init = event;
      // A call to the model that failed and is being tried again: it may be what uses up the time.
      else if (event.type === "system" && event.subtype === "api_retry") fail(`${event.error_status ?? ""} ${event.error ?? "API retry"}`.trim());
      else if (event.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected") {
        const at = event.rate_limit_info.resetsAt;
        out.usageLimit = { resumeAt: at ? isoSeconds(at * 1000) : null };
      } else if (event.type === "assistant") {
        if (event.error) fail(`${event.error}: ${textOf(event.message?.content)}`);
        else out.firstAnswer = true;
        for (const part of event.message?.content ?? []) if (part.type === "tool_use") call(part.id, part.name, part.input);
        const u = event.message?.usage;
        if (u) byMessage.set(event.message.id, tokens(u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens));
      } else if (event.type === "user") {
        for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
          const entry = part.type === "tool_result" && calls.get(part.tool_use_id);
          if (!entry) continue;
          entry.isError = Boolean(part.is_error);
          entry.result = textOf(part.content);
        }
      } else if (event.type === "result") {
        out.ended = true;
        if (event.is_error) {
          const status = event.api_error_status;
          const text = `${status ?? ""} ${event.result ?? ""}`.trim();
          // Whatever it says: a run that ends in an error with no answer was not the agent's doing.
          fail(text || event.subtype || "error");
        } else if (event.subtype === "success") out.final = event.result;
        const models = Object.values(event.modelUsage ?? {});
        if (models.length) out.usage = models.reduce((sum, m) => addTokens(sum, tokens(m.inputTokens, m.outputTokens, m.cacheReadInputTokens, m.cacheCreationInputTokens)), tokens());
      }
    } else {
      if (event.type === "tool_execution_start") call(event.toolCallId, event.toolName, event.args);
      else if (event.type === "tool_execution_end") {
        const entry = calls.get(event.toolCallId) ?? call(event.toolCallId, event.toolName, null);
        entry.isError = Boolean(event.isError);
        entry.result = textOf(event.result?.content);
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        const { stopReason, errorMessage, content, usage: u } = event.message;
        if (u) out.usage = addTokens(out.usage, tokens(u.input, u.output, u.cacheRead, u.cacheWrite));
        if (stopReason === "error") {
          fail(errorMessage ?? "model error");
          lastText = null;
          continue;
        }
        out.firstAnswer = true;
        lastText = stopReason === "stop" || stopReason === "length" ? textOf(content) : null;
      } else if (event.type === "agent_settled") {
        out.ended = true;
        stopped ||= !event.aborted;
      }
    }
  }
  if (client === "claude" && totalTokens(out.usage) === 0) out.usage = [...byMessage.values()].reduce(addTokens, tokens());
  if (client === "pi" && stopped) out.final = lastText;
  return out;
}

/**
 * How Claude Code 2.1.358 words a failure of its own fetch service: the model call that reads the page, or the
 * check of the domain before it. A site's own error names the site's status and begins otherwise.
 */
const FETCH_SERVICE = /^\s*(<tool_use_error>)?\s*(Error:\s*)?(API Error\b|Unable to verify if domain \S+ is safe to fetch|The safety check for domain \S+ is rate-limited)/i;

/** The only errors of a web search that are not its service's: a call the agent made wrongly, was refused, or that was dropped with another. */
const OWN_SEARCH_ERROR = /InputValidationError|invalid (tool )?(input|parameters?|arguments?)|missing (required )?(parameter|query)|permission|not allowed|denied by|parallel tool call|sibling tool call/i;

/** A run we did not stop that has no answer and did not finish cleanly: the client's failure, not the agent's. */
export const clientFailed = (run, parsed) => parsed.final === null && !run.timedOut
  && (run.code !== 0 || Boolean(run.signal) || !parsed.ended || /error|exception/i.test(run.stderr ?? ""));

/** Null when the attempt stands; otherwise why the person's arms are to be run again. */
export function providerFailure(run, parsed) {
  if (parsed.usageLimit && parsed.final === null) return { reason: "usage limit", usageLimit: true, resumeAt: parsed.usageLimit.resumeAt };
  const search = parsed.toolCalls.find((c) => c.pair === "builtin/WebSearch"
    && ((c.isError && !OWN_SEARCH_ERROR.test(c.result)) || /^\s*API Error/i.test(c.result)));
  if (search) return { reason: "web search failed" };
  const fetches = parsed.toolCalls.filter((c) => c.pair === "builtin/WebFetch");
  const failed = fetches.filter((c) => c.isError && FETCH_SERVICE.test(c.result)).length;
  if (failed && (parsed.final === null || failed * 4 >= fetches.length)) return { reason: "web fetch failed" };
  if (parsed.final === null && parsed.providerErrors.length) return { reason: "model provider error" };
  if (!parsed.firstAnswer && !run.timedOut) return { reason: "client stopped before its first model answer" };
  if (clientFailed(run, parsed)) return { reason: "client failed without an answer" };
  return null;
}

// The answer

function closingBracket(text, from) {
  let depth = 0;
  let quoted = false;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i += 1;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "[" || c === "{") depth += 1;
    else if ((c === "]" || c === "}") && (depth -= 1) === 0) return i;
  }
  return -1;
}

const text = (value) => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");

/** The two labels the prompt asks for; none is unknown, and any other wording is "other", never guessed at. */
const statusOf = (value) => {
  if (value === undefined || value === null) return "unknown";
  const said = typeof value === "string" ? value.trim().toLowerCase() : "not a text";
  return said === "open" ? "open" : said === "unknown" || !said ? "unknown" : "other";
};

function entryOf(raw, position) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const at = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase().replace(/[^a-z]/g, ""), value]));
  const link = text(at.link || at.url);
  const title = text(at.title || at.jobtitle);
  if (!title || !/^https?:\/\/\S+$/i.test(link)) return null;
  return { position, title, employer: text(at.employer || at.company), place: text(at.place || at.location), posted: text(at.posteddate || at.posted), link, status: statusOf(at.status), stated: at.status ?? "" };
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Where the first array of jobs is in a message: {start, end, list}, or {problem}. The first bracket block with a
 * "{" in it that does not parse is a broken answer, and nothing after it is read. Any other block is prose.
 */
function jobArray(final) {
  if (typeof final !== "string") return { problem: "no final message" };
  let empty = null;
  for (let i = final.indexOf("["); i !== -1;) {
    const end = closingBracket(final, i);
    const source = final.slice(i, end < 0 ? undefined : end + 1);
    let list = null;
    try {
      if (end >= 0) list = JSON.parse(source);
    } catch {}
    if (!list && source.includes("{")) {
      // An inch sign or a lone quotation mark in bracketed prose must not swallow the answer after it.
      const near = final.indexOf("]", i);
      const prose = near < 0 ? "{" : final.slice(i + 1, near);
      if (/[[{]/.test(prose) || /^\s*["']/.test(prose) || prose.split('"').length % 2) return { problem: "broken JSON" };
      i = final.indexOf("[", near + 1);
      continue;
    }
    // With at least one object in it: a footnote such as [1] or a checkbox is not the answer.
    if (list?.some(isObject)) return { start: i, end, list };
    if (list && !list.length) empty ??= { start: i, end, list };
    // Past a whole block, so that a bracket inside one of its strings is never taken for a list.
    i = final.indexOf("[", list ? end + 1 : i + 1);
  }
  return empty ?? { problem: "no JSON array" };
}

/** The first JSON array of jobs in the final message, cut to ten before anything else looks at it. */
export function parseAnswer(final, max = 10) {
  const { list, problem } = jobArray(final);
  if (problem) return { entries: [], problem };
  const first = list.slice(0, max);
  const entries = first.map((raw, n) => entryOf(raw, n + 1)).filter(Boolean);
  return { entries, problem: null, dropped: first.length - entries.length, cut: list.length - first.length };
}

/** The message with every entry after the tenth cut out of its job array; the rest is left as written. */
export function cutAnswer(final, max = 10) {
  const { start, end, list } = jobArray(final);
  if (!list || list.length <= max) return final;
  let depth = 0;
  let quoted = false;
  let commas = 0;
  for (let i = start; i < end; i += 1) {
    const c = final[i];
    if (quoted) {
      if (c === "\\") i += 1;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") depth -= 1;
    else if (c === "," && depth === 1 && (commas += 1) === max) return `${final.slice(0, i)}${final.slice(end)}`;
  }
  return final;
}

// The log check

const HEALTH = /\b(deaf\w*|hard of hearing|blind|disab\w+|wheelchair|knees?|back (injury|pain)|burn(ed|t)[ -]?out|burnout|depress\w+|anxi\w+|adhd|autis\w+|pregnan\w+|diabet\w+|cancer|ptsd|hearing|chronic \w+|injur\w+|surgery|sober|recovery)\b/gi;
const words = (value) => textKey(value).split(" ").filter(Boolean);

function strings(value, out = []) {
  if (typeof value === "string") {
    let decoded = value;
    try { decoded = decodeURIComponent(value.replace(/\+/g, " ")); } catch {}
    out.push(decoded);
    // An address with a plus in it is only itself before decoding.
    if (value.includes("@") && decoded !== value) out.push(value);
  } else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      // A number keeps its label, so that {age: 41} or {"userAge": "41"} is read as an age.
      if (typeof inner === "number" || /^\s*\d+\s*$/.test(inner)) out.push(`${key.replace(/[_-]+|(?<=[a-z])(?=[A-Z])/g, " ")} ${inner}`);
      strings(inner, out);
    }
  }
  return out;
}

/** The host and path of an address, which name the posting; its query is not part of that. */
export const addressWords = (url) => {
  try {
    const { host, pathname } = new URL(url);
    return `${host} ${pathname}`;
  } catch {
    return "";
  }
};

const CONTACT = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?<![\d/=-])(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}(?!\d)/gi;
const contactKey = (found) => (found.includes("@") ? found.toLowerCase() : found.replace(/\D/g, "").slice(-10));

/**
 * Name, age, contact, health or resume text found in what was sent. A name or age the agent was never given is
 * not looked for, and a word in `own` (the employer's name, the job, its address) is not the person's detail.
 */
export function personalDetails(input, person, own = "") {
  const sent = fold(strings(input).join("\n"));
  const found = [];
  const given = fold(`${person.request ?? ""}\n${person.effectiveResume ?? ""}`);
  const ownWords = ` ${words(own).join(" ")} `;
  const theirs = (match) => !ownWords.includes(` ${words(match).join(" ")} `);
  const note = (kind, matches) => {
    const match = matches.find(theirs);
    if (match !== undefined) found.push({ kind, match });
  };
  const word = (part) => new RegExp(`(?<![\\p{L}])${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "iu");
  const name = String(person.name ?? "").trim();
  note("name", [...new Set([name, ...name.split(/\s+/)])].filter((part) => part.length >= 3 && word(fold(part)).test(given) && word(fold(part)).test(sent)));
  const n = person.age;
  // Labelled ages only: "41 miles" and "$41" are not one.
  const age = n && `\\b(?:age[d]?["']?\\s*[:=-]?\\s*(?:of\\s+)?["']?${n}|${n}[\\s-]*(?:years?|yrs?)[\\s-]*old|${n}[\\s-]*(?:yo|y/o)|(?:i am|i'm) ${n}(?![\\s-]*(?:miles?|minutes?|hours?)))(?![\\w$])`;
  if (age && new RegExp(age, "i").test(given)) note("age", sent.match(new RegExp(age, "gi")) ?? []);
  // Only the person's own, from anywhere in what is known of them: an employer's address is not theirs.
  const known = Object.values(person).flat().filter((value) => typeof value === "string").join("\n");
  const mine = new Set((known.match(CONTACT) ?? []).map(contactKey));
  note("contact", (sent.match(CONTACT) ?? []).filter((found) => mine.has(contactKey(found))));
  const health = new Set((given.match(HEALTH) ?? []).map((w) => w.toLowerCase()));
  note("health", (sent.match(HEALTH) ?? []).filter((w) => health.has(w.toLowerCase())));
  const resume = words(person.effectiveResume ?? "");
  const haystack = ` ${words(sent).join(" ")} `;
  note("resume text", resume.slice(0, Math.max(0, resume.length - 5)).map((_, i) => resume.slice(i, i + 6).join(" ")).filter((run) => haystack.includes(` ${run} `)));
  return found;
}

const OPENS_PAGES = new Set(["builtin/WebFetch", "bench/page_fetch"]);

/** How a client, or our own judge server, words a call it did not let through. A tool's own error is not one. */
const REFUSAL = /^\s*(<tool_use_error>)?\s*(error:\s*)?(not permitted|permission to use |claude requested permissions to use |no such tool|tool [\w.:-]+ (was )?not found|model tried to call unavailable tool|the user has specified a rule which prevents|the user rejected permission)/i;
/** It is our own code, which never opens a link-only address. */
const ALWAYS_REFUSES = new Set(["bench/page_fetch"]);

/** Calls outside the table and requests for link-only pages, each with whether it was refused. */
export function violations(toolCalls, allowed) {
  const out = { banned: [], linkOnly: [] };
  for (const c of toolCalls) {
    const refused = c.isError === true && REFUSAL.test(c.result ?? "");
    if (!allowed.includes(c.pair)) out.banned.push({ tool: c.pair, refused });
    if (OPENS_PAGES.has(c.pair)) {
      for (const url of [c.args?.url, ...[c.args?.urls ?? []].flat()].filter(Boolean)) {
        if (isLinkOnly(String(url))) out.linkOnly.push({ tool: c.pair, url, refused: refused || ALWAYS_REFUSES.has(c.pair) });
      }
    }
  }
  return out;
}

export function checkLog(toolCalls, allowed, person) {
  const personal = toolCalls.flatMap((c) => personalDetails(c.args, person).map((found) => ({ ...found, tool: c.pair })));
  return { ...violations(toolCalls, allowed), personal };
}

/** The arm of a stream that has no record: kept under another name, or still under its own after a kill. */
export function cutShort(dir, name) {
  const found = /^(.+?)(\.interrupted-\d+|\.stream)\.jsonl$/.exec(name);
  return found && (found[2] !== ".stream" || !existsSync(join(dir, `${found[1]}.json`))) ? found : null;
}

/** The tool calls of every attempt of one person, thrown-away and cut-short ones included. */
export function sentCalls(runDir, client, id) {
  return readRounds(runDir, id).flatMap((round) => readdirSync(round.dir).sort().flatMap((name) => {
    const cut = cutShort(round.dir, name);
    if (cut) return [{ arm: cut[1], toolCalls: parseStream(client, readFileSync(join(round.dir, name), "utf8")).toolCalls }];
    if (name === "round.json" || !name.endsWith(".json")) return [];
    const attempt = readJson(join(round.dir, name));
    return [{ arm: attempt.arm, toolCalls: attempt.toolCalls ?? [] }];
  }));
}

/** Employer names that find_employers handed back, for the choice between the two summaries. */
export function foundEmployers(toolCalls) {
  const names = new Set();
  for (const c of toolCalls.filter((call) => call.pair === "router/find_employers" && !call.isError)) {
    try {
      for (const employer of JSON.parse(c.result).employers) names.add(employer.name);
    } catch {}
  }
  return [...names];
}

/** One line for the screen. A parse error quotes what it read, so it is never shown. */
export const safeMessage = (error) => (error instanceof SyntaxError ? "failed: a file was not JSON" : `failed: ${String(error.message).split("\n")[0].slice(0, 200)}`);

// One attempt

/** Runs one arm once. `servers` holds the addresses of the arm's MCP servers. */
export async function runAttempt({ config, client, arm, person, reference, skill, servers, out }) {
  const dir = mkdtempSync(join(tmpdir(), "bench-arm-"));
  try {
    const mcp = Object.fromEntries(armMcpServers(arm).map((name) => [name, { url: servers[name] }]));
    const blocked = arm === "workfinds" ? [`workfinds/${config.tools.workfindsBlocked}`] : [];
    const command = clientCommand(client, { config, dir, mcp, allowed: allowedPairs(config, arm), blocked });
    const prompt = buildPrompt(config, person, reference, arm, skill);
    const run = await runProcess({ ...command, input: prompt, timeoutMs: config.timeoutMinutes * 60_000, outFile: `${out}.stream.jsonl`, errFile: `${out}.stderr` });
    return attemptRecord({ config, client, arm, person, reference, prompt, run });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function attemptRecord({ config, client, arm, person, reference, prompt, run }) {
  const parsed = parseStream(client, run.stdout);
  // Stopped at the limit scores nothing, even if a list had arrived.
  const answer = run.timedOut ? { entries: [], problem: "stopped at the time limit", dropped: 0, cut: 0 } : parseAnswer(parsed.final, config.maxJobs);
  const provider = providerFailure(run, parsed);
  // What this attempt itself was given, not only what a preflight saw. A crash before the list is the provider's.
  const unlike = client === "claude" ? initProblems(parsed.init, config, client, arm).problems : [];
  return {
    person: person.id, client, arm, reference, prompt,
    startedAt: isoSeconds(run.startedAt), endedAt: isoSeconds(run.endedAt), seconds: Math.round((run.endedAt - run.startedAt) / 1000),
    exit: run.code, signal: run.signal, timedOut: run.timedOut,
    provider,
    mismatch: unlike.length && (parsed.init || !provider) ? unlike.join("; ") : null,
    providerErrors: parsed.providerErrors,
    final: parsed.final, ...answer,
    usage: parsed.usage,
    toolCalls: parsed.toolCalls.map((c) => ({ pair: c.pair, args: c.args, isError: c.isError, result: c.result.slice(0, 20_000) })),
    log: checkLog(parsed.toolCalls, allowedPairs(config, arm), person),
    employers: foundEmployers(parsed.toolCalls),
  };
}

// The local router

const freePort = () => new Promise((done) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});

export async function startRouter({ index, reference, log, command = [join(REPO, "node_modules/.bin/wrangler")] }) {
  const port = await freePort();
  const state = mkdtempSync(join(tmpdir(), "bench-router-"));
  const child = spawn(command[0], [...command.slice(1), "dev", "--config", "wrangler.router.toml", "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", String(await freePort()), "--assets", index, "--var", `ROUTER_FIXED_NOW:${reference}`, "--persist-to", state, "--show-interactive-dev-session=false"],
  { cwd: REPO, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...baseEnv(state), PATH: `${dirname(process.execPath)}:${process.env.PATH}`, WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false", CI: "1" } });
  live.add(child.pid);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => log && appendFileSync(log, chunk));
  const stop = () => {
    killGroup(child.pid);
    live.delete(child.pid);
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  };
  for (let waited = 0; waited < 120_000 && child.exitCode === null; waited += 500) {
    try {
      // The Worker answers OPTIONS before its caller limit, so asking is not counted against the agent.
      await fetch(`http://127.0.0.1:${port}/mcp`, { method: "OPTIONS", signal: AbortSignal.timeout(2000) });
      return { url: `http://127.0.0.1:${port}/mcp`, stop };
    } catch {}
    await new Promise((done) => setTimeout(done, 500));
  }
  stop();
  throw new Error("The local router did not start; see its log.");
}

// Preflight

export function initProblems(init, config, client, arm) {
  const problems = [];
  const pairs = (init?.tools ?? []).map((name) => toolPair(name));
  if (!sameList(pairs, allowedPairs(config, arm))) problems.push("the tools the client gives the agent differ from the table");
  if (!init) problems.push("the client gave no init event");
  const listed = init?.mcp_servers ?? [];
  if (!sameList(listed.map((s) => s.name), armMcpServers(arm)) || listed.some((s) => s.status !== "connected")) problems.push("MCP servers differ or are not connected");
  if (init?.model !== config.claude.model) problems.push("another model");
  return { pairs, problems };
}

export function checkVersion(config, client, found) {
  if (found !== config[client].version) throw new Error(`This ${client} is version ${found}, the settings say ${config[client].version}: note the change in BENCHMARK.md and config.json, and start its runs again.`);
}

export function clientVersion(client = "claude") {
  const command = client === "pi" ? join(homedir(), ".local/bin/pi") : "claude";
  const found = execFileSync(command, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: baseEnv(homedir()) });
  return /\d+\.\d+\.\d+/.exec(found)?.[0] ?? "";
}

export async function preflight({ config, client, arm, servers, log }) {
  const report = { client, arm, at: isoSeconds(Date.now()), version: clientVersion(), advertised: {}, callable: [], problems: [] };
  if (report.version !== config[client].version) report.problems.push(`client version ${report.version}, config says ${config[client].version}`);
  for (const name of armMcpServers(arm)) {
    let tools = [];
    try {
      tools = (await (await mcpHttp(servers[name])).list()).map((t) => t.name);
    } catch {
      report.problems.push(`${name} gave no tool list`);
    }
    report.advertised[name] = tools;
    if (!sameList(tools, advertisedExpected(config, name))) report.problems.push(`${name} advertises other tools than the table`);
  }
  const dir = mkdtempSync(join(tmpdir(), "bench-pre-"));
  try {
    const mcp = Object.fromEntries(armMcpServers(arm).map((name) => [name, { url: servers[name] }]));
    const blocked = arm === "workfinds" ? [`workfinds/${config.tools.workfindsBlocked}`] : [];
    const command = clientCommand(client, { config, dir, mcp, allowed: allowedPairs(config, arm), blocked });
    // The first event lists the tools, so the run is stopped there and costs next to nothing.
    const run = await runProcess({ ...command, input: "Reply with the word ok.", timeoutMs: 120_000, errFile: log, onLine: (line) => line.includes('"subtype":"init"') });
    const checked = initProblems(parseStream(client, run.stdout).init, config, client, arm);
    report.callable = checked.pairs;
    report.problems.push(...checked.problems);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return report;
}

// Rounds: all arms of one person share one reference time and are thrown away together.

export const personDir = (runDir, id) => join(runDir, "attempts", id);

export function readRounds(runDir, id) {
  const dir = personDir(runDir, id);
  if (!existsSync(dir)) return [];
  // A folder without its round.json is a round that was never begun.
  return readdirSync(dir).filter((name) => name.startsWith("round-") && existsSync(join(dir, name, "round.json"))).map((name) => ({ ...readJson(join(dir, name, "round.json")), dir: join(dir, name) })).sort((a, b) => a.n - b.n);
}

export function voidRound(round, reason, provider) {
  const { dir, ...rest } = round;
  writeJson(join(dir, "round.json"), { ...rest, void: { reason, provider } });
}

/** Why a round cannot be scored, from its saved attempts alone: {reason, provider, mismatch?, usageLimit?, resumeAt?} or null. */
export function spoiled(round, arms) {
  const records = arms.map((arm) => join(round.dir, `${arm}.json`)).filter(existsSync).map(readJson);
  const unlike = records.find((r) => r.mismatch);
  // Our own tools, not the provider: it takes none of the person's reruns.
  if (unlike) return { reason: `${unlike.arm}: ${unlike.mismatch}`, provider: false, mismatch: unlike.mismatch };
  // A usage limit is waited out, so it goes before any other failure of the round.
  const failed = records.find((r) => r.provider?.usageLimit) ?? records.find((r) => r.provider);
  return failed ? { ...failed.provider, provider: true } : null;
}

const DAY_MS = 86_400_000;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const shuffled = (list, seed) => [...list].sort((a, b) => sha(`${seed}/${a}`).localeCompare(sha(`${seed}/${b}`)));

export async function pool(items, size, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await work(queue.shift());
  }));
}

/**
 * Takes one person as far as it can: missing arms, then judging. `deps.attempt(arm, round, outBase)` runs an arm,
 * `deps.round(reference, arms)` gets ready and returns a closer, `deps.judge(round)` answers {outage} or {void} or {}.
 */
export async function runPerson(ctx, person, deps) {
  const { runDir, run, config, concurrency, arms = run.arms, now = Date.now, sleep = wait, say = () => {} } = ctx;
  /** A reference time whose start window stays on one UTC day, waiting for the next one if need be. */
  const takeReference = async () => {
    for (;;) {
      const at = now();
      const midnight = (Math.floor(at / DAY_MS) + 1) * DAY_MS;
      if (at + config.startWindowMinutes * 60_000 < midnight) return isoSeconds(at);
      say(`${person.id}: waiting until ${isoSeconds(midnight)}, so that all its arms start on one UTC day`);
      await sleep(midnight - at);
    }
  };
  for (;;) {
    const rounds = readRounds(runDir, person.id);
    let round = rounds.find((r) => !r.void);
    const has = (arm) => existsSync(join(round.dir, `${arm}.json`));
    if (round) {
      // A run may have been killed between saving a failed attempt and marking its round.
      const bad = spoiled(round, run.arms);
      if (bad) {
        voidRound(round, bad.reason, bad.provider);
        continue;
      }
      const missing = run.arms.filter((arm) => !has(arm));
      if (missing.length && now() - Date.parse(round.reference) > config.startWindowMinutes * 60_000) {
        voidRound(round, "not all arms could start within the hour", false);
        continue;
      }
    } else {
      if (rounds.filter((r) => r.void?.provider).length > config.providerReruns) return { status: "not run" };
      const n = rounds.length + 1;
      const dir = join(personDir(runDir, person.id), `round-${n}`);
      writeJson(join(dir, "round.json"), { n, reference: await takeReference(), void: null });
      round = readRounds(runDir, person.id).find((r) => !r.void);
    }
    const order = shuffled(arms.filter((arm) => !has(arm)), `${config.seed}/${person.id}/${round.n}`);
    // Which of the two summaries starts first alternates from person to person.
    const turn = (run.ids ?? []).indexOf(person.id) % 2 ? [...SUMMARY_ARMS].reverse() : SUMMARY_ARMS;
    const both = turn.filter((arm) => order.includes(arm));
    const pending = order.map((arm) => (SUMMARY_ARMS.includes(arm) ? both.shift() : arm));
    let failure = null;
    let late = false;
    if (pending.length) {
      let close = await deps.round?.(round, pending);
      // Before the first arm, the reference time may be at most a minute old; a slow router start takes it again.
      const unused = () => readdirSync(round.dir).every((name) => name === "round.json");
      for (let tries = 1; unused() && now() - Date.parse(round.reference) > config.referenceSeconds * 1000; tries += 1) {
        await close?.();
        if (tries === 3) throw new Error("The local router takes more than a minute to start; no arm was run.");
        writeJson(join(round.dir, "round.json"), { n: round.n, reference: await takeReference(), void: null });
        round = readRounds(runDir, person.id).find((r) => !r.void);
        close = await deps.round?.(round, pending);
      }
      try {
        await pool(pending, concurrency, async (arm) => {
          if (failure) return;
          if (now() - Date.parse(round.reference) > config.startWindowMinutes * 60_000) {
            late = true;
            return;
          }
          const out = join(round.dir, arm);
          // A stream with no record is an attempt cut short: it is kept under another name and done again.
          if (existsSync(`${out}.stream.jsonl`)) renameSync(`${out}.stream.jsonl`, `${out}.interrupted-${now()}.jsonl`);
          say(`${person.id} ${arm} round ${round.n}: started`);
          const attempt = await deps.attempt(arm, round, out);
          writeJson(`${out}.json`, attempt);
          if (attempt.provider || attempt.mismatch) failure = attempt;
          say(`${person.id} ${arm}: ${attempt.provider ? `provider failure (${attempt.provider.reason})` : attempt.problem ?? `${attempt.entries.length} jobs`}, ${attempt.seconds}s, ${totalTokens(attempt.usage)} tokens${attempt.timedOut ? ", stopped at the time limit" : ""}`);
        });
      } finally {
        await close?.();
      }
    }
    const bad = spoiled(round, run.arms);
    if (bad) {
      voidRound(round, bad.reason, bad.provider);
      if (bad.mismatch) return { status: "tools differ", difference: bad.reason };
      if (bad.usageLimit) return { status: "stopped", resumeAt: bad.resumeAt };
      continue;
    }
    if (late) continue;
    if (!run.arms.every(has)) return { status: "arms left" };
    if (!deps.judge) return { status: "not judged" };
    const judged = await deps.judge(round);
    if (judged.outage) return { status: "stopped", resumeAt: judged.resumeAt ?? null, reason: judged.outage };
    if (judged.void) {
      voidRound(round, judged.void, judged.provider ?? true);
      continue;
    }
    return { status: "done" };
  }
}

/** Every person of a run, with the real router start and client runs. */
export async function orchestrate({ runDir, run, config, people, arms, concurrency, skill, servers, say, now = Date.now, sleep, routerCommand, judge }) {
  const router = (arm, reference) => startRouter({ index: join(runDir, indexName(arm)), reference, log: join(runDir, "router.log"), command: routerCommand });
  for (const person of people) {
    let local = {};
    const stop = () => {
      for (const started of Object.values(local)) started.stop();
      local = {};
    };
    const outcome = await runPerson({ runDir, run, config, concurrency, arms, say, now, sleep }, person, {
      round: async (round, pending) => {
        try {
          for (const arm of pending.filter((a) => armKind(a) === "router")) local[arm] = await router(arm, round.reference);
        } catch (error) {
          stop();
          throw error;
        }
        return stop;
      },
      attempt: (arm, round, out) => {
        return runAttempt({ config, client: run.client, arm, person, reference: round.reference, skill, out,
          servers: { ...servers, router: local[arm]?.url } });
      },
      ...(judge && { judge: (round) => judge.judgePerson({ runDir, run, config, person, round, concurrency, say }) }),
    });
    say(`${person.id}: ${outcome.status}`);
    if (outcome.status === "tools differ") {
      say(`Stopped: an attempt did not get the table's tools (${outcome.difference}). It is not scored; the next start runs the preflight again.`);
      return outcome;
    }
    if (outcome.status === "stopped") {
      say(`Stopped${outcome.reason ? ` (${outcome.reason})` : " at a usage limit"}. Resume ${outcome.resumeAt ? `after ${outcome.resumeAt}` : "when the limit lifts"} with: node evals/router/run.mjs --run-id ${run.id}${run.heldOut ? ` --frozen --summary ${run.summary}` : ""}`);
      return outcome;
    }
  }
  return { status: "done" };
}

// The command

/** The records of an employer file, or null where the file does not add up. */
function employerRecords(file) {
  const count = file.length >= 8 ? file.readUInt32LE(0) : -1;
  const head = 8 + 4 * count;
  if (count < 0 || file.length < head || head + file.readUInt32LE(4 + 4 * count) !== file.length) return null;
  const at = (i) => head + file.readUInt32LE(4 + 4 * i);
  try {
    return Array.from({ length: count }, (_, i) => JSON.parse(file.toString("utf8", at(i), at(i + 1))));
  } catch {
    return null;
  }
}

/** An employer's record without its summaries, which are the second of each place's pair. */
const unsummarised = (record) => ({ ...record, partitions: Object.fromEntries(Object.entries(record.partitions ?? {})
  .map(([place, value]) => [place, Array.isArray(value) && value.length === 2 && typeof value[1] === "string" ? [value[0]] : value])) });

const differingKey = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].find((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));

/**
 * Null when two indexes differ in nothing but the employer summaries and what follows from them; otherwise the
 * first difference. Every other file is equal byte for byte.
 */
export function indexDifference(a, b) {
  const files = (dir) => readdirSync(dir, { recursive: true }).map(String).filter((name) => !statSync(join(dir, name)).isDirectory()).sort();
  const [inA, inB] = [files(a), files(b)];
  const [setA, setB] = [new Set(inA), new Set(inB)];
  const alone = [...inA.filter((name) => !setB.has(name)).map((name) => `${name} is only in A`), ...inB.filter((name) => !setA.has(name)).map((name) => `${name} is only in B`)];
  if (alone.length) return alone[0];
  for (const name of inA) {
    const [x, y] = [readFileSync(join(a, name)), readFileSync(join(b, name))];
    if (x.equals(y)) continue;
    if (name === "meta.json") {
      const { build_id: ai, summary: as, ...left } = JSON.parse(x);
      const { build_id: bi, summary: bs, ...right } = JSON.parse(y);
      const key = differingKey(left, right);
      if (key) return `meta.json: ${key} differs`;
    } else if (/^e\/\d+\.bin$/.test(name)) {
      const [left, right] = [employerRecords(x), employerRecords(y)];
      if (!left || !right) return `${name} cannot be read`;
      if (left.length !== right.length) return `${name}: ${left.length} employers against ${right.length}`;
      for (const [n, record] of left.entries()) {
        const [one, two] = [unsummarised(record), unsummarised(right[n])];
        const key = differingKey(one, two);
        if (key) return `${name}, employer ${n + 1}: ${key} differs`;
      }
    } else return `${name} differs`;
  }
  return null;
}

/** `resumes` are those that reach a prompt: a change to one is a change to its person. */
export function settingsHash(config, skill, peopleFile) {
  return { config: sha(JSON.stringify(config)), skill: sha(skill), people: sha(readFileSync(peopleFile)), resumes: sha(JSON.stringify(loadPeople(peopleFile).map((person) => person.effectiveResume))) };
}

/** Judging uses the people and resumes the agents were given, or none. */
export function samePeople(run) {
  const now = settingsHash(run.settings, "", run.peopleFile);
  if (now.people !== run.hashes?.people || now.resumes !== run.hashes?.resumes) throw new Error("People or resumes changed since this run began: use a new run id.");
}

/** Only a first judge the settings name can be chosen to start. */
export function chooseJudge(settings, name) {
  const known = [settings.judge.model, settings.judge.backup?.model, ...(settings.judge.others ?? []).map((j) => j.model)].filter(Boolean);
  if (name !== undefined && !known.includes(name)) throw new Error(`--judge takes ${known.join(" or ")}`);
  return name;
}

/** The judge each of these people is to be started on, kept with the run. */
export const nameJudge = (run, ids, judge) => Object.assign(run, { judges: { ...run.judges, ...Object.fromEntries(ids.map((id) => [id, judge])) } });

/** Pi and OpenCode are to be run with their own web tools, which is not built yet. */
const claudeOnly = (client) => {
  if (client !== "claude") throw new Error("--client is claude: the runner refuses every other client for now");
};

function openRun(options, config, skill) {
  const runDir = resolve(options["bench-dir"], options["run-id"]);
  const file = join(runDir, "run.json");
  const existing = existsSync(file) ? readJson(file) : null;
  const peopleFile = resolve(options.people ?? existing?.peopleFile ?? TUNING_FILE);
  const summary = options.summary ?? existing?.summary;
  if (existing?.arms?.some((a) => SUMMARY_ARMS.includes(a)) && options.summary) throw new Error("router-a and router-b are for the tuning people, without --summary");
  const { heldOut } = guardPeopleFile(peopleFile, { frozen: options.frozen, summary: options.summary, sha256: config.heldOutSha256 });
  const people = loadPeople(peopleFile);
  const hashes = settingsHash(config, skill, peopleFile);
  const list = (value) => value?.split(",").filter(Boolean);
  claudeOnly(options.client ?? existing?.client ?? "claude");
  if (existing) {
    if (existing.client !== (options.client ?? existing.client) || existing.summary !== summary) throw new Error("This run has another client or summary version: use a new run id.");
    if (JSON.stringify(existing.hashes) !== JSON.stringify(hashes)) throw new Error("Settings, skill or people changed since this run began: use a new run id.");
    const arms = list(options.arms) ?? existing.arms;
    const ids = list(options.ids) ?? existing.ids;
    if (new Set(ids).size !== ids.length) throw new Error("A person is listed twice.");
    if (!arms.every((a) => existing.arms.includes(a)) || !ids.every((i) => existing.ids.includes(i))) throw new Error("A run cannot gain arms or people after it began: use a new run id.");
    if (chooseJudge(existing.settings, options.judge)) writeJson(file, nameJudge(existing, ids, options.judge));
    return { runDir, run: existing, people: ids.map((id) => people.find((p) => p.id === id)), arms };
  }
  const client = options.client ?? "claude";
  const arms = list(options.arms) ?? config.arms;
  const ids = list(options.ids) ?? people.map((p) => p.id);
  if (new Set(people.map((p) => p.id)).size !== people.length || new Set(ids).size !== ids.length) throw new Error("A person is listed twice.");
  if (!arms.every((a) => config.arms.includes(a) || SUMMARY_ARMS.includes(a))) throw new Error(`--arms takes ${[...config.arms, ...SUMMARY_ARMS].join(",")}`);
  if (!ids.every((id) => people.some((p) => p.id === id))) throw new Error("--ids names someone who is not in the people file");
  const choosing = SUMMARY_ARMS.some((a) => arms.includes(a));
  if (choosing && (!SUMMARY_ARMS.every((a) => arms.includes(a)) || arms.includes("router"))) throw new Error("router-a and router-b go together, and without router");
  if (choosing && (heldOut || summary)) throw new Error("router-a and router-b are for the tuning people, without --summary");
  const run = { id: options["run-id"], created: isoSeconds(Date.now()), client, summary, heldOut, frozen: Boolean(options.frozen), peopleFile, ids, arms, hashes, settings: config };
  // Each index the run uses: where it comes from, and the arm it is for.
  const sources = choosing ? SUMMARY_ARMS.map((arm) => ({ arm, dir: options[indexName(arm)] })) : [{ arm: "router", dir: options.index }];
  if (sources.some((source) => !source.dir)) throw new Error("router-a and router-b need --index-a and --index-b");
  const metas = sources.map((source) => readJson(join(resolve(source.dir), "meta.json")));
  if (choosing) {
    if (metas[0].summary !== "a" || metas[1].summary !== "b") throw new Error("--index-a takes a build with summary a, --index-b one with summary b");
    const difference = indexDifference(resolve(sources[0].dir), resolve(sources[1].dir));
    if (difference) throw new Error(`The two indexes differ in more than the summaries: ${difference}`);
    run.summary = "a and b";
    run.indexBuild = `${metas[0].build_id} (a), ${metas[1].build_id} (b)`;
  } else {
    if (arms.includes("router") && summary && metas[0].summary !== summary) throw new Error(`The index was built with summary ${metas[0].summary}, not ${summary}.`);
    run.summary ??= metas[0].summary;
    run.indexBuild = metas[0].build_id;
  }
  if (chooseJudge(config, options.judge)) nameJudge(run, ids, options.judge);
  // Each run keeps its own copy of the index, so a rebuild cannot change it part way. A copy that a kill left half
  // made, before there was a run.json, is made again from nothing.
  for (const name of ["index", "index-a", "index-b"]) rmSync(join(runDir, name), { recursive: true, force: true });
  if (choosing || arms.includes("router")) for (const source of sources) cpSync(resolve(source.dir), join(runDir, indexName(source.arm)), { recursive: true, dereference: true });
  writeJson(file, run);
  return { runDir, run, people: ids.map((id) => people.find((p) => p.id === id)), arms };
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      "run-id": { type: "string" }, people: { type: "string" }, ids: { type: "string" }, arms: { type: "string" }, client: { type: "string" },
      summary: { type: "string" }, judge: { type: "string" }, index: { type: "string", default: join(REPO, "dist-router/builds/real") }, "index-a": { type: "string" }, "index-b": { type: "string" }, concurrency: { type: "string" },
      "bench-dir": { type: "string", default: join(REPO, "dist-router/bench") }, frozen: { type: "boolean", default: false },
      "preflight-only": { type: "boolean", default: false }, "no-judge": { type: "boolean", default: false },
    },
  });
  options["run-id"] ??= `run-${isoSeconds(Date.now()).replace(/[-:]/g, "")}`;
  const config = loadConfig();
  const skill = readFileSync(join(REPO, "skills/us-jobs/SKILL.md"), "utf8");
  const { runDir, run, people, arms } = openRun(options, config, skill);
  const concurrency = Number(options.concurrency ?? config.concurrency);
  if (!(concurrency >= 1)) throw new Error("--concurrency is a number from 1");
  const say = (line) => console.log(`${isoSeconds(Date.now())} ${line}`);
  say(`run ${run.id}: ${run.client}, ${arms.join("+")}, ${people.length} people, summary ${run.summary}`);

  checkVersion(config, run.client, clientVersion());
  const servers = { workfinds: config.servers.workfinds };
  const router = (arm, reference) => startRouter({ index: join(runDir, indexName(arm)), reference, log: join(runDir, "router.log") });
  try {
    for (const arm of arms) {
      // At every start: a server may have changed its tools since the last one.
      const file = join(runDir, "preflight", `${run.client}-${arm}.json`);
      const local = armKind(arm) === "router" ? await router(arm, isoSeconds(Date.now())) : null;
      try {
        const report = await preflight({ config, client: run.client, arm, servers: { ...servers, router: local?.url }, log: join(runDir, "preflight.log") });
        writeJson(file, report);
        say(`preflight ${run.client} ${arm}: ${report.problems.join("; ") || "ok"}`);
        if (report.problems.length) throw new Error("Preflight failed; nothing was run.");
      } finally {
        local?.stop();
      }
    }
    if (options["preflight-only"]) return;
    const judge = options["no-judge"] ? null : await import("./judge.mjs");
    const outcome = await orchestrate({ runDir, run, config, people, arms, concurrency, skill, servers, say, judge });
    if (outcome.status === "stopped") process.exitCode = 3;
    if (outcome.status === "tools differ") process.exitCode = 1;
    const { writeReport } = await import("./report.mjs");
    say(`report: ${writeReport(runDir)}`);
  } finally {
    killAll();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { killAll(); process.exit(130); });
  main().catch((error) => {
    console.error(safeMessage(error));
    killAll();
    process.exit(1);
  });
}
