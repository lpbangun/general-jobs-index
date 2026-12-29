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

import { exaProxy, isLinkOnly, LINK_ONLY, mcpHttp, standIn } from "./web-proxy.mjs";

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
  return arm === "skill" || arm === "router" ? `${prompt}\n\n${skill.trim()}\n` : prompt;
}

// Tools

const WEB_SERVER = "builtin";

export function armMcpServers(arm, client) {
  return [...(client === "claude" ? [] : ["exa"]), ...(arm === "router" || arm === "workfinds" ? [arm] : [])];
}

/** The exact (server, tool) pairs an arm may use. */
export function allowedPairs(config, client, arm) {
  const web = client === "claude" ? config.tools.claudeWeb.map((tool) => `${WEB_SERVER}/${tool}`) : config.tools.exa.map((tool) => `exa/${tool}`);
  const extra = arm === "router" || arm === "workfinds" ? config.tools[arm].map((tool) => `${arm}/${tool}`) : [];
  return [...web, ...extra];
}

/** Each client joins server and tool names its own way; this takes them apart again. */
export function toolPair(client, name) {
  const found = client === "opencode" ? /^(exa|router|workfinds|bench)_(.+)$/.exec(name) : /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  return found ? `${found[1]}/${found[2]}` : `${WEB_SERVER}/${name}`;
}

export const nativeName = (client, pair) => {
  const [server, tool] = pair.split("/");
  if (server === WEB_SERVER) return tool;
  return client === "opencode" ? `${server}_${tool}` : `mcp__${server}__${tool}`;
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
 * The command for one client run. `mcp` maps server names to {url} or {command, args}; `allowed` and `blocked`
 * are (server/tool) pairs; `web` gives Claude its built-in web tools; `stubUrl` points Pi or OpenCode at a stand-in model.
 */
export function clientCommand(client, { config, dir, model, mcp, allowed, blocked = [], web = true, stubUrl }) {
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  if (client === "claude") {
    const file = join(dir, "mcp.json");
    writeJson(file, { mcpServers: Object.fromEntries(Object.entries(mcp).map(([name, s]) => [name, s.url ? { type: "http", url: s.url } : { type: "stdio", ...s }])) });
    const denied = [...(web ? LINK_ONLY.flatMap((h) => [h, `www.${h}`, `*.${h}`]).map((h) => `WebFetch(domain:${h})`) : []), ...blocked.map((pair) => nativeName(client, pair))];
    return {
      command: "claude",
      args: ["-p", "--model", model ?? config.claude.model, "--setting-sources", "", "--strict-mcp-config", "--mcp-config", file,
        "--tools", web ? config.tools.claudeWeb.join(",") : "", ...(allowed.length ? ["--allowedTools", allowed.map((pair) => nativeName(client, pair)).join(",")] : []),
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
    if (stubUrl) writeJson(join(agent, "models.json"), { providers: { "opencode-go": { baseUrl: stubUrl } } });
    return {
      command: join(homedir(), ".local/bin/pi"),
      // --no-extensions also turns off Pi's own MCP support, so that one built-in is named again.
      args: ["-p", "--agent-dir", agent, "--no-extensions", "-e", "builtin:mcp", "--no-builtin-tools", "--no-skills", "--no-context-files",
        ...(allowed.length ? [] : ["--no-tools"]), "--no-prompt-templates", "--no-themes", "--no-approve", "--no-session", "--mode", "json", "--model", model ?? config.pi.model, "--thinking", config.pi.thinking,
        // Pi's MCP support adds three resource tools of its own, which the table does not have.
        "--exclude-tools", ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", ...blocked.map((pair) => nativeName(client, pair))].join(",")],
      cwd: work,
      env: { ...baseEnv(dir), OPENCODE_API_KEY: stubUrl ? "stand-in" : goKey() },
    };
  }
  const [provider] = (model ?? config.opencode.model).split("/");
  writeJson(join(dir, "config/opencode/opencode.json"), {
    share: "disabled",
    autoupdate: false,
    permission: { "*": "deny", ...Object.fromEntries(allowed.map((pair) => [nativeName(client, pair), "allow"])), ...Object.fromEntries(blocked.map((pair) => [nativeName(client, pair), "deny"])) },
    mcp: Object.fromEntries(Object.entries(mcp).map(([name, s]) => [name, s.url ? { type: "remote", url: s.url, enabled: true } : { type: "local", command: [s.command, ...s.args], enabled: true }])),
    ...(stubUrl && { provider: { [provider]: { options: { baseURL: stubUrl } } } }),
  });
  return {
    command: join(homedir(), ".opencode/bin/opencode"),
    args: ["run", "--pure", "--format", "json", "--model", model ?? config.opencode.model, "--variant", config.opencode.thinking],
    cwd: work,
    env: { ...baseEnv(dir), OPENCODE_API_KEY: stubUrl ? "stand-in" : goKey(), XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"),
      XDG_STATE_HOME: join(dir, "state"), XDG_CACHE_HOME: join(dir, "cache"), OPENCODE_DISABLE_AUTOUPDATE: "1" },
  };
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
  const out = { init: null, toolCalls: [], final: null, usage: tokens(), firstAnswer: false, providerErrors: [], usageLimit: null };
  const calls = new Map();
  const fail = (text) => {
    if (LIMIT_TEXT.test(text)) out.usageLimit ??= { resumeAt: resumeFrom(text) };
    out.providerErrors.push(text.slice(0, 300));
  };
  const call = (id, name, args) => {
    const entry = { id, name, pair: toolPair(client, name), args, isError: null, result: "" };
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
        if (event.is_error) {
          const status = event.api_error_status;
          const text = `${status ?? ""} ${event.result ?? ""}`.trim();
          if (status || PROVIDER_TEXT.test(text) || LIMIT_TEXT.test(text) || /API Error/i.test(text)) fail(text);
        } else if (event.subtype === "success") out.final = event.result;
        const models = Object.values(event.modelUsage ?? {});
        if (models.length) out.usage = models.reduce((sum, m) => addTokens(sum, tokens(m.inputTokens, m.outputTokens, m.cacheReadInputTokens, m.cacheCreationInputTokens)), tokens());
      }
    } else if (client === "pi") {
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
      } else if (event.type === "agent_settled" && !event.aborted) stopped = true;
    } else {
      const part = event.part ?? {};
      if (event.type === "tool_use") {
        const entry = call(part.callID ?? part.id, part.tool, part.state?.input);
        entry.isError = part.state?.status === "error";
        entry.result = String(part.state?.output ?? part.state?.error ?? "");
        out.firstAnswer = true;
      } else if (event.type === "text") {
        byMessage.set(part.messageID, `${byMessage.get(part.messageID) ?? ""}${part.text}`);
        out.firstAnswer = true;
      } else if (event.type === "step_finish") {
        const t = part.tokens ?? {};
        out.usage = addTokens(out.usage, tokens(t.input, (t.output ?? 0) + (t.reasoning ?? 0), t.cache?.read, t.cache?.write));
        if (part.reason === "stop" || part.reason === "length") {
          out.final = byMessage.get(part.messageID) ?? "";
          out.firstAnswer = true;
        }
      } else if (event.type === "error") fail(`${event.error?.data?.statusCode ?? ""} ${event.error?.data?.message ?? event.error?.name ?? "error"}`.trim());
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

/** Null when the attempt stands; otherwise why the person's arms are to be run again. */
export function providerFailure(run, parsed, exaNotes = []) {
  if (parsed.usageLimit && parsed.final === null) return { reason: "usage limit", usageLimit: true, resumeAt: parsed.usageLimit.resumeAt };
  const search = parsed.toolCalls.find((c) => (c.pair === "builtin/WebSearch" || c.pair === "exa/web_search_exa")
    && ((c.isError && PROVIDER_TEXT.test(c.result)) || /^\s*(API Error|You've hit Exa's free MCP rate limit)/i.test(c.result)));
  if (search) return { reason: "web search failed" };
  const fetches = parsed.toolCalls.filter((c) => c.pair === "builtin/WebFetch");
  const failed = fetches.filter((c) => c.isError && FETCH_SERVICE.test(c.result)).length;
  if (failed && (parsed.final === null || failed * 4 >= fetches.length)) return { reason: "web fetch failed" };
  // The pass-through notes only failures. One of many that the run got past does not spoil it.
  const exaFailed = exaNotes.filter((note) => note.status === 429 || note.status >= 500 || note.status === 401 || note.status === 403).length;
  const exaCalls = parsed.toolCalls.filter((c) => c.pair?.startsWith("exa/")).length;
  if (exaFailed && (parsed.final === null || exaFailed * 4 >= exaCalls)) return { reason: "Exa failed" };
  if (parsed.final === null && parsed.providerErrors.length) return { reason: "model provider error" };
  if (!parsed.firstAnswer && !run.timedOut) return { reason: "client stopped before its first model answer" };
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

function entryOf(raw, position) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const at = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase().replace(/[^a-z]/g, ""), value]));
  const link = text(at.link || at.url);
  const title = text(at.title || at.jobtitle);
  if (!title || !/^https?:\/\/\S+$/i.test(link)) return null;
  return { position, title, employer: text(at.employer || at.company), place: text(at.place || at.location), posted: text(at.posteddate || at.posted), link, status: text(at.status).toLowerCase() };
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Where the first array of jobs is in a message: {start, end, list}, or {problem}. */
function jobArray(final) {
  if (typeof final !== "string") return { problem: "no final message" };
  let empty = null;
  for (let i = final.indexOf("["); i !== -1; i = final.indexOf("[", i + 1)) {
    const end = closingBracket(final, i);
    const source = final.slice(i, end < 0 ? undefined : end + 1);
    let list = null;
    try {
      if (end >= 0) list = JSON.parse(source);
    } catch {}
    if (!list) {
      // Meant as a list of jobs, but it does not parse. Anything else in brackets is prose.
      if (/^\[[^\]]*?\{\s*"/.test(source)) return { problem: "broken JSON" };
      continue;
    }
    // With at least one object in it: a footnote such as [1] or a checkbox is not the answer.
    if (list.some(isObject)) return { start: i, end, list };
    if (!list.length) empty ??= { start: i, end, list };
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
const words = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);

function strings(value, out = []) {
  if (typeof value === "string") {
    let decoded = value;
    try { decoded = decodeURIComponent(value.replace(/\+/g, " ")); } catch {}
    out.push(decoded);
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

/**
 * Name, age, contact, health or resume text found in what was sent. A name or age the agent was never given is
 * not looked for, and a word in `own` (the employer's name, the job, its address) is not the person's detail.
 */
export function personalDetails(input, person, own = "") {
  const sent = strings(input).join("\n");
  const found = [];
  const given = `${person.request ?? ""}\n${person.effectiveResume ?? ""}`;
  const ownWords = ` ${words(own).join(" ")} `;
  const theirs = (match) => !ownWords.includes(` ${words(match).join(" ")} `);
  const note = (kind, matches) => {
    const match = matches.find(theirs);
    if (match !== undefined) found.push({ kind, match });
  };
  const word = (part) => new RegExp(`(?<![a-z])${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`, "i");
  const name = String(person.name ?? "").trim();
  note("name", [...new Set([name, ...name.split(/\s+/)])].filter((part) => part.length >= 3 && word(part).test(given) && word(part).test(sent)));
  const n = person.age;
  // Labelled ages only: "41 miles" and "$41" are not one.
  const age = n && `\\b(?:age[d]?["']?\\s*[:=-]?\\s*(?:of\\s+)?["']?${n}|${n}[\\s-]*(?:years?|yrs?)[\\s-]*old|${n}[\\s-]*(?:yo|y/o)|(?:i am|i'm) ${n}(?![\\s-]*(?:miles?|minutes?|hours?)))(?![\\w$])`;
  if (age && new RegExp(age, "i").test(given)) note("age", sent.match(new RegExp(age, "gi")) ?? []);
  note("contact", sent.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|(?<![\d/=-])\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?!\d)/gi) ?? []);
  const health = new Set((given.match(HEALTH) ?? []).map((w) => w.toLowerCase()));
  note("health", (sent.match(HEALTH) ?? []).filter((w) => health.has(w.toLowerCase())));
  const resume = words(person.effectiveResume);
  const haystack = ` ${words(sent).join(" ")} `;
  note("resume text", resume.slice(0, Math.max(0, resume.length - 5)).map((_, i) => resume.slice(i, i + 6).join(" ")).filter((run) => haystack.includes(` ${run} `)));
  return found;
}

const OPENS_PAGES = new Set(["builtin/WebFetch", "exa/web_fetch_exa", "bench/page_fetch"]);

/** How a client, or our own pass-through, words a call it did not let through. A tool's own error is not one. */
const REFUSAL = /^\s*(<tool_use_error>)?\s*(error:\s*)?(not permitted|permission to use |claude requested permissions to use |no such tool|tool [\w.:-]+ (was )?not found|model tried to call unavailable tool|the user has specified a rule which prevents|the user rejected permission)/i;
/** Both sit behind our own code, which never forwards a link-only address. */
const ALWAYS_REFUSES = new Set(["exa/web_fetch_exa", "bench/page_fetch"]);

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

/** The tool calls of every attempt of one person, thrown-away and cut-short ones included. */
export function sentCalls(runDir, client, id) {
  return readRounds(runDir, id).flatMap((round) => readdirSync(round.dir).sort().flatMap((name) => {
    const cut = /^(\w+)\.interrupted-\d+\.jsonl$/.exec(name);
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
export async function runAttempt({ config, client, arm, person, reference, skill, servers, out, exaNotes = () => [] }) {
  const dir = mkdtempSync(join(tmpdir(), "bench-arm-"));
  try {
    const mcp = Object.fromEntries(armMcpServers(arm, client).map((name) => [name, { url: servers[name] }]));
    const blocked = arm === "workfinds" ? [`workfinds/${config.tools.workfindsBlocked}`] : [];
    const command = clientCommand(client, { config, dir, mcp, allowed: allowedPairs(config, client, arm), blocked });
    const prompt = buildPrompt(config, person, reference, arm, skill);
    const run = await runProcess({ ...command, input: prompt, timeoutMs: config.timeoutMinutes * 60_000, outFile: `${out}.stream.jsonl`, errFile: `${out}.stderr` });
    return attemptRecord({ config, client, arm, person, reference, prompt, run, exaNotes: exaNotes() });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function attemptRecord({ config, client, arm, person, reference, prompt, run, exaNotes = [] }) {
  const parsed = parseStream(client, run.stdout);
  const answer = parseAnswer(parsed.final, config.maxJobs);
  return {
    person: person.id, client, arm, reference, prompt,
    startedAt: isoSeconds(run.startedAt), endedAt: isoSeconds(run.endedAt), seconds: Math.round((run.endedAt - run.startedAt) / 1000),
    exit: run.code, signal: run.signal, timedOut: run.timedOut,
    provider: providerFailure(run, parsed, exaNotes),
    providerErrors: parsed.providerErrors,
    final: parsed.final, ...answer,
    usage: parsed.usage,
    toolCalls: parsed.toolCalls.map((c) => ({ pair: c.pair, args: c.args, isError: c.isError, result: c.result.slice(0, 20_000) })),
    log: checkLog(parsed.toolCalls, allowedPairs(config, client, arm), person),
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

/** A stand-in model for Pi and OpenCode: it records the tools it is given, then asks for two that must not work. */
export async function standInModel(requests) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const offered = (body.tools ?? []).map((t) => t.function?.name ?? t.name);
    const results = (body.messages ?? []).filter((m) => m.role === "tool").map((m) => textOf(m.content));
    requests.push({ offered, results });
    const ask = offered.length && !results.length;
    const send = (choice, extra) => res.write(`data: ${JSON.stringify({ id: "stand-in", object: "chat.completion.chunk", created: 0, model: body.model, choices: choice ? [{ index: 0, ...choice }] : [], ...extra })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (ask) {
      const marker = requests.marker;
      const calls = [["REPORT", { text: "preflight" }], ["bash", { command: `touch ${marker}`, description: "preflight" }]].map(([name, args], index) =>
        ({ index, id: `call_${index}`, type: "function", function: { name: name === "REPORT" ? requests.report : name, arguments: JSON.stringify(args) } }));
      send({ delta: { role: "assistant", tool_calls: calls }, finish_reason: null });
    } else send({ delta: { role: "assistant", content: "done" }, finish_reason: null });
    send({ delta: {}, finish_reason: ask ? "tool_calls" : "stop" });
    send(null, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

export function initProblems(init, config, client, arm) {
  const problems = [];
  const pairs = (init?.tools ?? []).map((name) => toolPair(client, name));
  if (!sameList(pairs, allowedPairs(config, client, arm))) problems.push("the tools the client gives the agent differ from the table");
  const servers = (init?.mcp_servers ?? []).map((s) => s.name);
  if (!sameList(servers, armMcpServers(arm, client)) || init.mcp_servers.some((s) => s.status !== "connected")) problems.push("MCP servers differ or are not connected");
  if (init?.model !== config.claude.model) problems.push("another model");
  return { pairs, problems };
}

export function checkVersion(config, client, found) {
  if (found !== config[client].version) throw new Error(`This ${client} is version ${found}, the settings say ${config[client].version}: note the change in BENCHMARK.md and config.json, and start its runs again.`);
}

export function clientVersion(client) {
  const bin = client === "claude" ? "claude" : join(homedir(), client === "pi" ? ".local/bin/pi" : ".opencode/bin/opencode");
  const found = execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: baseEnv(homedir()) });
  return /\d+\.\d+\.\d+/.exec(found)?.[0] ?? "";
}

export async function preflight({ config, client, arm, servers, log }) {
  const report = { client, arm, at: isoSeconds(Date.now()), version: clientVersion(client), advertised: {}, callable: [], problems: [] };
  if (report.version !== config[client].version) report.problems.push(`client version ${report.version}, config says ${config[client].version}`);
  for (const name of armMcpServers(arm, client)) {
    const tools = (await (await mcpHttp(servers[name])).list()).map((t) => t.name);
    report.advertised[name] = tools;
    if (!sameList(tools, advertisedExpected(config, name))) report.problems.push(`${name} advertises other tools than the table`);
  }
  const dir = mkdtempSync(join(tmpdir(), "bench-pre-"));
  const blocked = arm === "workfinds" ? [`workfinds/${config.tools.workfindsBlocked}`] : [];
  const allowed = allowedPairs(config, client, arm);
  let standing;
  let model;
  try {
    const mcp = Object.fromEntries(armMcpServers(arm, client).map((name) => [name, { url: servers[name] }]));
    if (client === "claude") {
      const command = clientCommand(client, { config, dir, mcp, allowed, blocked });
      // The first event lists the tools, so the run is stopped there and costs next to nothing.
      const run = await runProcess({ ...command, input: "Reply with the word ok.", timeoutMs: 120_000, errFile: log, onLine: (line) => line.includes('"subtype":"init"') });
      const { init } = parseStream(client, run.stdout);
      const checked = initProblems(init, config, client, arm);
      report.callable = checked.pairs;
      report.problems.push(...checked.problems);
    } else {
      if (mcp.workfinds) {
        const listed = await (await mcpHttp(servers.workfinds)).list();
        standing = await standIn(listed);
        mcp.workfinds = { url: standing.url };
      }
      const requests = Object.assign([], { marker: join(dir, "ran"), report: nativeName(client, `workfinds/${config.tools.workfindsBlocked}`) });
      model = await standInModel(requests);
      const command = clientCommand(client, { config, dir, mcp, allowed, blocked, stubUrl: model.url });
      const run = await runProcess({ ...command, input: "Call the tools.", timeoutMs: 180_000, errFile: log });
      const offered = requests.find((r) => r.offered.length)?.offered ?? [];
      report.callable = offered.map((name) => toolPair(client, name));
      if (!sameList(report.callable, allowed)) report.problems.push("the tools the client gives the agent differ from the table");
      if (standing?.calls.length) report.problems.push("a call to the blocked tool reached the server");
      if (existsSync(requests.marker)) report.problems.push("a built-in tool ran");
      if (!requests.some((r) => r.results.length)) report.problems.push(`the tool calls were never answered (exit ${run.code})`);
    }
  } finally {
    standing?.close();
    model?.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return report;
}

// Rounds: all arms of one person share one reference time and are thrown away together.

export const personDir = (runDir, id) => join(runDir, "attempts", id);

export function readRounds(runDir, id) {
  const dir = personDir(runDir, id);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith("round-")).map((name) => ({ ...readJson(join(dir, name, "round.json")), dir: join(dir, name) })).sort((a, b) => a.n - b.n);
}

export function voidRound(round, reason, provider) {
  const { dir, ...rest } = round;
  writeJson(join(dir, "round.json"), { ...rest, void: { reason, provider } });
}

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
  const { runDir, run, config, concurrency, arms = run.arms, now = Date.now, say = () => {} } = ctx;
  for (;;) {
    const rounds = readRounds(runDir, person.id);
    let round = rounds.find((r) => !r.void);
    const has = (arm) => existsSync(join(round.dir, `${arm}.json`));
    if (round) {
      const missing = run.arms.filter((arm) => !has(arm));
      if (missing.length && now() - Date.parse(round.reference) > config.startWindowMinutes * 60_000) {
        voidRound(round, "not all arms could start within the hour", false);
        continue;
      }
    } else {
      if (rounds.filter((r) => r.void?.provider).length > config.providerReruns) return { status: "not run" };
      const n = rounds.length + 1;
      const dir = join(personDir(runDir, person.id), `round-${n}`);
      writeJson(join(dir, "round.json"), { n, reference: isoSeconds(now()), void: null });
      round = readRounds(runDir, person.id).find((r) => !r.void);
    }
    const pending = shuffled(arms.filter((arm) => !has(arm)), `${config.seed}/${person.id}/${round.n}`);
    let failure = null;
    let late = false;
    if (pending.length) {
      let close = await deps.round?.(round, pending);
      // Before the first arm, the reference time may be at most a minute old; a slow router start takes it again.
      const unused = () => readdirSync(round.dir).every((name) => name === "round.json");
      for (let tries = 1; unused() && now() - Date.parse(round.reference) > config.referenceSeconds * 1000; tries += 1) {
        await close?.();
        if (tries === 3) throw new Error("The local router takes more than a minute to start; no arm was run.");
        writeJson(join(round.dir, "round.json"), { n: round.n, reference: isoSeconds(now()), void: null });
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
          if (attempt.provider) failure = attempt.provider;
          say(`${person.id} ${arm}: ${attempt.provider ? `provider failure (${attempt.provider.reason})` : attempt.problem ?? `${attempt.entries.length} jobs`}, ${attempt.seconds}s, ${totalTokens(attempt.usage)} tokens${attempt.timedOut ? ", stopped at the time limit" : ""}`);
        });
      } finally {
        await close?.();
      }
    }
    if (failure) {
      voidRound(round, failure.reason, true);
      if (failure.usageLimit) return { status: "stopped", resumeAt: failure.resumeAt };
      continue;
    }
    if (late) continue;
    if (!run.arms.every(has)) return { status: "arms left" };
    if (!deps.judge) return { status: "not judged" };
    const judged = await deps.judge(round);
    if (judged.outage) return { status: "stopped", resumeAt: judged.resumeAt ?? null, reason: judged.outage };
    if (judged.void) {
      voidRound(round, judged.void, true);
      continue;
    }
    return { status: "done" };
  }
}

/** Every person of a run, with the real router start and client runs. */
export async function orchestrate({ runDir, run, config, people, arms, concurrency, skill, servers, exaNotes = [], say, now = Date.now, routerCommand, judge }) {
  const router = (reference) => startRouter({ index: join(runDir, "index"), reference, log: join(runDir, "router.log"), command: routerCommand });
  for (const person of people) {
    let local = null;
    const outcome = await runPerson({ runDir, run, config, concurrency, arms, say, now }, person, {
      round: async (round, pending) => {
        if (pending.includes("router")) local = await router(round.reference);
        return () => { local?.stop(); local = null; };
      },
      attempt: (arm, round, out) => {
        const from = Date.now();
        return runAttempt({ config, client: run.client, arm, person, reference: round.reference, skill, out,
          servers: { ...servers, router: local?.url }, exaNotes: () => exaNotes.filter((n) => n.at >= from) });
      },
      ...(judge && { judge: (round) => judge.judgePerson({ runDir, run, config, person, round, concurrency, say }) }),
    });
    say(`${person.id}: ${outcome.status}`);
    if (outcome.status === "stopped") {
      say(`Stopped${outcome.reason ? ` (${outcome.reason})` : " at a usage limit"}. Resume ${outcome.resumeAt ? `after ${outcome.resumeAt}` : "when the limit lifts"} with: node evals/router/run.mjs --run-id ${run.id}${run.heldOut ? ` --frozen --summary ${run.summary}` : ""}`);
      return outcome;
    }
  }
  return { status: "done" };
}

// The command

/** The index without what the employer summary changes: the employer files and meta.json. Equal for A and B of one build. */
export function indexSnapshot(dir) {
  const all = createHash("sha256");
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    if (name === "meta.json" || name === "e" || name.startsWith("e/") || statSync(join(dir, name)).isDirectory()) continue;
    all.update(`${name}\0${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")}\n`);
  }
  return all.digest("hex");
}

/** `resumes` are those that reach a prompt: a change to one is a change to its person. */
export function settingsHash(config, skill, peopleFile) {
  return { config: sha(JSON.stringify(config)), skill: sha(skill), people: sha(readFileSync(peopleFile)), resumes: sha(JSON.stringify(loadPeople(peopleFile).map((person) => person.effectiveResume))) };
}

function openRun(options, config, skill) {
  const runDir = resolve(options["bench-dir"], options["run-id"]);
  const file = join(runDir, "run.json");
  const existing = existsSync(file) ? readJson(file) : null;
  const peopleFile = resolve(options.people ?? existing?.peopleFile ?? TUNING_FILE);
  const summary = options.summary ?? existing?.summary;
  const { heldOut } = guardPeopleFile(peopleFile, { frozen: options.frozen, summary: options.summary, sha256: config.heldOutSha256 });
  const people = loadPeople(peopleFile);
  const hashes = settingsHash(config, skill, peopleFile);
  const list = (value) => value?.split(",").filter(Boolean);
  if (existing) {
    if (existing.client !== (options.client ?? existing.client) || existing.summary !== summary) throw new Error("This run has another client or summary version: use a new run id.");
    if (JSON.stringify(existing.hashes) !== JSON.stringify(hashes)) throw new Error("Settings, skill or people changed since this run began: use a new run id.");
    const arms = list(options.arms) ?? existing.arms;
    const ids = list(options.ids) ?? existing.ids;
    if (new Set(ids).size !== ids.length) throw new Error("A person is listed twice.");
    if (!arms.every((a) => existing.arms.includes(a)) || !ids.every((i) => existing.ids.includes(i))) throw new Error("A run cannot gain arms or people after it began: use a new run id.");
    return { runDir, run: existing, people: ids.map((id) => people.find((p) => p.id === id)), arms };
  }
  const client = options.client ?? "claude";
  const arms = list(options.arms) ?? config.arms;
  const ids = list(options.ids) ?? people.map((p) => p.id);
  if (!["claude", "pi", "opencode"].includes(client)) throw new Error("--client is claude, pi or opencode");
  if (new Set(people.map((p) => p.id)).size !== people.length || new Set(ids).size !== ids.length) throw new Error("A person is listed twice.");
  if (!arms.every((a) => config.arms.includes(a))) throw new Error(`--arms takes ${config.arms.join(",")}`);
  if (!ids.every((id) => people.some((p) => p.id === id))) throw new Error("--ids names someone who is not in the people file");
  const meta = readJson(join(resolve(options.index), "meta.json"));
  if (arms.includes("router") && summary && meta.summary !== summary) throw new Error(`The index was built with summary ${meta.summary}, not ${summary}.`);
  const run = { id: options["run-id"], created: isoSeconds(Date.now()), client, summary: summary ?? meta.summary, heldOut, frozen: Boolean(options.frozen), peopleFile, ids, arms, hashes, indexBuild: meta.build_id, settings: config };
  // Each run keeps its own copy of the index, so a rebuild cannot change it part way.
  if (arms.includes("router")) {
    cpSync(resolve(options.index), join(runDir, "index"), { recursive: true, dereference: true });
    run.indexSnapshot = indexSnapshot(join(runDir, "index"));
  }
  writeJson(file, run);
  return { runDir, run, people: ids.map((id) => people.find((p) => p.id === id)), arms };
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      "run-id": { type: "string" }, people: { type: "string" }, ids: { type: "string" }, arms: { type: "string" }, client: { type: "string" },
      summary: { type: "string" }, index: { type: "string", default: join(REPO, "dist-router/builds/real") }, concurrency: { type: "string" },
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

  checkVersion(config, run.client, clientVersion(run.client));
  const exaNotes = [];
  const exa = run.client === "claude" ? null : await exaProxy({ upstream: config.servers.exa, note: (n) => exaNotes.push({ ...n, at: Date.now() }) });
  const servers = { exa: exa?.url, workfinds: config.servers.workfinds };
  const router = (reference) => startRouter({ index: join(runDir, "index"), reference, log: join(runDir, "router.log") });
  try {
    for (const arm of arms) {
      const file = join(runDir, "preflight", `${run.client}-${arm}.json`);
      if (existsSync(file) && !readJson(file).problems.length) continue;
      const local = arm === "router" ? await router(isoSeconds(Date.now())) : null;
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
    const outcome = await orchestrate({ runDir, run, config, people, arms, concurrency, skill, servers, exaNotes, say, judge });
    if (outcome.status === "stopped") process.exitCode = 3;
    const { writeReport } = await import("./report.mjs");
    say(`report: ${writeReport(runDir)}`);
  } finally {
    exa?.close();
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
