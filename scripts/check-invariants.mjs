#!/usr/bin/env node
// Repo invariant checker — `pnpm lint` (contract decision #18).
//
// EXACTLY four rule groups, and deliberately NO force-push checking
// (decision #58: no force-push is written process policy in AGENTS.md and
// README.md — never a monitoring subsystem):
//
//   (a) MIT header — the exact ported header line is line 1 of every src/lib/*.ts
//   (b) link-only hosts — tests/fixtures/forbidden-hosts.json lists the sites we
//       may link to but never fetch, and no manifest entry may point at one
//       (owner decision 2026-12-29; naming or linking to them is allowed)
//   (c) forbidden tech — login, fit-scoring and vector/LLM tokens must not appear
//       under src/: the user's own agent does the reasoning
//   (d) secrets — no credential/token patterns (assigned literals included) in
//       any repository file
//
// The file list comes from git (`ls-files` + untracked-but-not-ignored), so
// node_modules/, dist/ and local .wrangler state are out of scope by
// construction. Offline, dependency-free (Node 22 built-ins only).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HEADER_LINE =
  "// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.";
const FORBIDDEN_HOST_FIXTURE = "tests/fixtures/forbidden-hosts.json";

const LINK_ONLY_REQUIRED = ["linkedin.com", "indeed.com"];

const LIB_FILE = /^src\/lib\/[^/]+\.ts$/;

// Group (c): no sign-in, no fit scoring, no inference we would have to fund.
const FORBIDDEN_TECH = [
  {
    label: "auth-social",
    pattern: /oauth|passport|client_secret|sign[- ]in[- ]with|auth0|social[-_ ]?login|session[_-]?cookie/i,
  },
  {
    label: "scoring",
    pattern: /scoring|hiring[-_ ]?score|candidate[-_ ]?score|fit[-_ ]?score|matchScoreBps/i,
  },
  {
    label: "vectors/LLM/quota",
    pattern: /embedding|vector|pinecone|chroma|openai|anthropic|langchain|\bllm\b|quota/i,
  },
];

// Group (d): the credential shapes of VAL-INV-012 (env-var NAMES are fine;
// assigned literal values are not).
const SECRET_PATTERNS = [
  { label: "AWS access key", pattern: /AKIA[0-9A-Z]{16}/ },
  { label: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "GitHub token", pattern: /ghp_[A-Za-z0-9]{30,}/ },
  { label: "Slack token", pattern: /xox[baprs]-/ },
  { label: "OpenAI-style key", pattern: /sk-[A-Za-z0-9]{20,}/ },
  { label: "Google API key", pattern: /AIza[0-9A-Za-z_-]{35}/ },
  {
    label: "assigned credential literal",
    pattern: /(?:api[_-]?key|client[_-]?secret|password|passwd|secret[_-]?key)\s*[:=]\s*["'][^"'\n]{8,}["']/i,
  },
  { label: "bearer token literal", pattern: /bearer\s+[A-Za-z0-9._-]{20,}/i },
];
const SECRET_FILENAME = /(^|\/)\.env($|\.)|\.pem$|\.key$|(^|\/)id_rsa($|\.)|(^|\/)credentials\.(json|ya?ml)$/;

const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const failures = [];
const fail = (message) => failures.push(message);

/** Tracked files plus untracked-but-not-ignored ones (never node_modules/dist). */
function repositoryFiles() {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  })
    .split("\0")
    .filter((file) => file.length > 0)
    .sort();
}

/** File text, or null for binary payloads (a NUL byte in the first 8 KiB). */
function readText(relativePath) {
  const bytes = readFileSync(join(repoRoot, relativePath));
  if (bytes.subarray(0, 8192).includes(0)) return null;
  return bytes.toString("utf8");
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** (a) exact MIT header as line 1 of every src/lib/*.ts. */
function checkMitHeader(files) {
  const libFiles = files.filter((file) => LIB_FILE.test(file));
  if (libFiles.length === 0) fail("(a) MIT header: no src/lib/*.ts files found");
  for (const file of libFiles) {
    const text = readText(file);
    if (text === null) {
      fail(`(a) MIT header: ${file}: unreadable (binary)`);
      continue;
    }
    if (text.split("\n", 1)[0] !== HEADER_LINE) {
      fail(`(a) MIT header: ${file}: line 1 must be exactly: ${HEADER_LINE}`);
    }
  }
  return libFiles.length;
}

/** (b) link-only hosts are listed, and no manifest URL points at one. */
function checkLinkOnlyHosts(files) {
  const text = files.includes(FORBIDDEN_HOST_FIXTURE) ? readText(FORBIDDEN_HOST_FIXTURE) : null;
  const hosts = text === null ? [] : JSON.parse(text).hosts;
  for (const host of LINK_ONLY_REQUIRED) {
    if (!hosts.includes(host)) fail(`(b) link-only hosts: ${FORBIDDEN_HOST_FIXTURE} must list ${host}`);
  }
  for (const file of files.filter((name) => /^manifest\/[^/]+\.json$/.test(name))) {
    for (const match of readText(file).matchAll(/https?:\/\/([^/"\s:?#]+)/gi)) {
      const hostname = match[1].toLowerCase();
      if (hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))) {
        fail(`(b) link-only hosts: ${file}: ${hostname} must never be a fetch source`);
      }
    }
  }
  return hosts.length;
}

/** (c) forbidden-tech tokens absent from src/. */
function checkForbiddenTech(files) {
  const srcFiles = files.filter((file) => file.startsWith("src/"));
  if (srcFiles.length === 0) fail("(c) forbidden tech: no src/ files found");
  for (const file of srcFiles) {
    const text = readText(file);
    if (text === null) continue;
    for (const { label, pattern } of FORBIDDEN_TECH) {
      const match = pattern.exec(text);
      if (match) {
        fail(
          `(c) forbidden tech: ${file}:${lineOf(text, match.index)}: "${label}" token ${JSON.stringify(match[0])} under src/`
        );
      }
    }
  }
  return srcFiles.length;
}

/** (d) no secret patterns (and no credential-looking filenames). */
function checkSecrets(files) {
  let scanned = 0;
  for (const file of files) {
    if (SECRET_FILENAME.test(file)) {
      fail(`(d) secrets: ${file}: credential-looking filename must not be committed`);
    }
    const text = readText(file);
    if (text === null) continue;
    scanned += 1;
    for (const { label, pattern } of SECRET_PATTERNS) {
      const match = pattern.exec(text);
      if (match) {
        fail(`(d) secrets: ${file}:${lineOf(text, match.index)}: ${label} pattern`);
      }
    }
  }
  return scanned;
}

const files = repositoryFiles();
const libCount = checkMitHeader(files);
const linkOnlyCount = checkLinkOnlyHosts(files);
const srcCount = checkForbiddenTech(files);
const secretScanned = checkSecrets(files);

if (failures.length > 0) {
  console.error(`check-invariants: FAILED (${failures.length} finding${failures.length === 1 ? "" : "s"})`);
  for (const failure of failures) console.error(`  ${failure}`);
  console.error(
    "rule groups: (a) MIT header (b) link-only hosts (c) forbidden tech under src/ (d) secrets — no force-push checking (decision #58)"
  );
  process.exit(1);
}

console.log("check-invariants: OK");
console.log(`  (a) MIT header: exact line 1 on ${libCount} src/lib/*.ts files`);
console.log(`  (b) link-only hosts: ${linkOnlyCount} listed, none used as a manifest source`);
console.log(`  (c) forbidden tech: ${srcCount} src/ files scanned, none present`);
console.log(`  (d) secrets: ${secretScanned} files scanned, no token patterns`);
