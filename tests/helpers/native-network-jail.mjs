// Test-process-only guard for Node's native DNS/HTTPS paths. It deliberately
// does not replace global fetch (Workable pacing identity is tested there),
// does not patch node:http, and leaves localhost-only HTTP fixture serving apart.
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const key = Symbol.for("gji.test.native-network-jail");
if (!globalThis[key]) {
  const calls = [];
  const patched = [];
  const isLocalLookup = (host) => {
    const normalized = String(host).replace(/\.$/, "").toLowerCase();
    if (normalized === "localhost" || normalized === "::1") return true;
    if (!/^127(?:\.\d{1,3}){3}$/.test(normalized)) return false;
    return normalized.split(".").every((octet) => Number(octet) <= 255);
  };
  const patch = (target, name, label, allowLocalLookup = false) => {
    const original = target[name];
    if (typeof original !== "function") return;
    target[name] = (...args) => {
      const targetName = String(args[0] ?? "");
      if (allowLocalLookup && isLocalLookup(targetName)) return original(...args);
      calls.push(`${label}:${targetName}`);
      throw new Error(`native-network-jail: ${label} blocked (${targetName})`);
    };
    patched.push({ target, name, original });
  };
  const dnsMethods = [
    "lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa",
    "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa",
    "resolveSrv", "resolveTxt", "reverse",
  ];
  for (const method of dnsMethods) {
    const allowLocalLookup = method === "lookup";
    patch(dns, method, `dns.${method}`, allowLocalLookup);
    patch(dnsPromises, method, `dns.promises.${method}`, allowLocalLookup);
  }
  patch(https, "request", "https.request");
  patch(https, "get", "https.get");
  syncBuiltinESMExports();
  globalThis[key] = {
    calls,
    restore() {
      for (const { target, name, original } of patched.reverse()) target[name] = original;
      syncBuiltinESMExports();
      delete globalThis[key];
    },
  };
}
