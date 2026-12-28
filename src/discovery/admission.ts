import type { D1Driver } from "../db/d1-driver";
import { isManifestSector } from "../../manifest/schema";
import { CANONICAL_VERIFIER_USER_AGENT } from "../lib/uas";
import { CanonicalHttpError, canonicalEndpoint, fetchCanonicalBoard, paceCanonicalProviderRequest } from "../lib/ats-adapters";
import { requiresSourceAttribution, sourceAttribution } from "./source-attribution";
import type { AtsProvider } from "../lib/provider-types";
import { createHttpTransport, WIKIDATA_EMPLOYER_SOURCE_ID } from "./collectors";
import { paceReviewedHost, setReviewedHostCooldown } from "./host-pacing";
import { deriveEmployerManifestSectorEvidence, deriveJobSectorEvidence } from "./job-sector";
import { launchRegistryContains, loadLaunchRegistryIndex } from "./launch-registry";
import {
  canonicalJson,
  loadReviewedSourceReceipts,
  sha256,
} from "./operations";
import type { ApprovedManifestBoard, ManifestBoard } from "../ingest/manifest";

export const DISCOVERY_ADMISSION_POLICY_VERSION = "gji.discovery.admission.v1";
const AUTOMATED_PROVIDERS: readonly AtsProvider[] = [
  "ashby", "greenhouse", "lever", "workable", "recruitee", "personio", "smartrecruiters",
];

export type ProviderAdmissionRule = {
  api_scope: "canonical_public_job_postings";
  api_origin: string;
  robots_url: string;
  terms_url: string;
  redistribution: "metadata_only";
  permitted_fields: ["apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title"];
  evidence_rule: "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot";
  max_rps: number;
  honor_retry_after: true;
  /** Whole normalized board must fit; never truncate a canonical snapshot. */
  max_postings_per_board?: number;
};

export type DiscoveryAdmissionPolicy = {
  version: typeof DISCOVERY_ADMISSION_POLICY_VERSION;
  max_admissions_per_cycle: number;
  minimum_us_eligible_jobs: 1;
  permitted_sources: string[];
  permitted_providers: AtsProvider[];
  provider_rules: Partial<Record<AtsProvider, ProviderAdmissionRule>>;
  /** Explicit extra authority; absent preserves net-new-only pilot refresh. */
  refresh_launch_providers?: AtsProvider[];
};

export type NetworkAllowance = {
  maxRequests: number;
  maxBytes: number;
  maxRuntimeMs: number;
};

export type BoardVerification = {
  verified: boolean;
  endpoint: string;
  jobs: number;
  requests: number;
  bytes: number;
  observed_at: string;
  status?: number;
  retry_after_ms?: number | null;
  failure_kind?: "permission_denied" | "rate_limited" | "transient";
  error?: string;
};

export type AdmissionSafetyCheck = (requestDelta?: number, byteDelta?: number) => Promise<void>;

export type CandidateBoardVerifier = (
  board: Pick<ApprovedManifestBoard, "provider" | "board_id">,
  providerRule: ProviderAdmissionRule,
  allowance: NetworkAllowance,
  observedAt: string,
  ensureActive: AdmissionSafetyCheck,
  sharedTransport?: ReturnType<typeof createHttpTransport>,
  hostPacer?: typeof paceReviewedHost,
) => Promise<BoardVerification>;

export type AdmissionCandidate = {
  candidate_id: string;
  source_id: string;
  employer: string;
  domain: string;
  sector: string;
  evidence_url: string;
  provider: string;
  board_id: string;
  careers_url: string;
  evidence_json: string;
  verification_attempts: number;
};

export type AdmissionResult = {
  admissions: Array<{ provider: string; board_id: string; employer_domain: string; source_id: string }>;
  requests: number;
  bytes: number;
  verified_candidates: number;
  rejected_candidates: number;
  waiting_for_receipt: number;
  policy_state: "disabled" | "missing_grant" | "active";
};

const METADATA_FIELDS = [
  "apply_url", "canonical_url", "employment_type", "location", "published_at", "remote_status", "sector", "title",
] as const;
const ADMISSION_EVIDENCE_RULE = "approved_source_receipt_plus_employer_domain_evidence_plus_complete_us_canonical_snapshot" as const;

function providerProbeBoard(provider: AtsProvider): string {
  if (provider === "personio") return "policy-probe.jobs.personio.de";
  return "policy-probe";
}

function providerOriginTemplate(provider: AtsProvider): { api: string; robots: string } {
  if (provider === "personio") return { api: "https://{board_id}", robots: "https://{board_id}/robots.txt" };
  if (provider === "recruitee") return { api: "https://{board_id}.recruitee.com", robots: "https://{board_id}.recruitee.com/robots.txt" };
  const origin = new URL(canonicalEndpoint(provider, providerProbeBoard(provider))).origin;
  return { api: origin, robots: `${origin}/robots.txt` };
}

function providerOriginForBoard(provider: AtsProvider, boardId: string): string {
  const template = providerOriginTemplate(provider).api;
  return template.replace("{board_id}", encodeURIComponent(boardId));
}

function providerRobotsForBoard(provider: AtsProvider, boardId: string): string {
  const template = providerOriginTemplate(provider).robots;
  return template.replace("{board_id}", encodeURIComponent(boardId));
}

export function validateAdmissionPolicy(value: unknown): DiscoveryAdmissionPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("discovery_admission_policy_invalid");
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input).sort();
  const expected = ["max_admissions_per_cycle", "minimum_us_eligible_jobs", "permitted_providers", "permitted_sources", "provider_rules", "version"].sort();
  const expectedKeys = input.refresh_launch_providers === undefined ? expected : [...expected, "refresh_launch_providers"].sort();
  if (canonicalJson(keys) !== canonicalJson(expectedKeys) || input.version !== DISCOVERY_ADMISSION_POLICY_VERSION ||
      input.minimum_us_eligible_jobs !== 1 || !Number.isInteger(input.max_admissions_per_cycle) ||
      Number(input.max_admissions_per_cycle) < 1 || Number(input.max_admissions_per_cycle) > 3 ||
      !Array.isArray(input.permitted_sources) || input.permitted_sources.length < 1 || input.permitted_sources.length > 100 ||
      !input.permitted_sources.every((item) => typeof item === "string" && /^[a-z0-9][a-z0-9-]{1,79}$/.test(item)) ||
      new Set(input.permitted_sources).size !== input.permitted_sources.length ||
      !Array.isArray(input.permitted_providers) || input.permitted_providers.length < 1 || input.permitted_providers.length > AUTOMATED_PROVIDERS.length ||
      !input.permitted_providers.every((item) => AUTOMATED_PROVIDERS.includes(item as AtsProvider)) ||
      new Set(input.permitted_providers).size !== input.permitted_providers.length ||
      !input.provider_rules || typeof input.provider_rules !== "object" || Array.isArray(input.provider_rules)) {
    throw new Error("discovery_admission_policy_invalid");
  }
  const providerRules = input.provider_rules as Record<string, unknown>;
  const providers = [...input.permitted_providers as AtsProvider[]].sort();
  if (canonicalJson(Object.keys(providerRules).sort()) !== canonicalJson(providers)) {
    throw new Error("discovery_admission_policy_invalid");
  }
  const normalizedRules: Partial<Record<AtsProvider, ProviderAdmissionRule>> = {};
  for (const provider of providers) {
    const value = providerRules[provider];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("discovery_admission_policy_invalid");
    const rule = value as Record<string, unknown>;
    const ruleKeys = Object.keys(rule).sort();
    const expectedRuleKeys = ["api_scope", "api_origin", "robots_url", "terms_url", "redistribution", "permitted_fields", "evidence_rule", "max_rps", "honor_retry_after"].sort();
    const originTemplate = providerOriginTemplate(provider);
    const terms = httpsUrl(rule.terms_url);
    const dynamicOrigin = originTemplate.api.includes("{board_id}");
    const robotsValue = dynamicOrigin
      ? (rule.robots_url === originTemplate.robots &&
         httpsUrl(String(rule.robots_url).replace("{board_id}", providerProbeBoard(provider)))
        ? originTemplate.robots : "")
      : httpsUrl(rule.robots_url);
    if (!robotsValue || !terms) throw new Error("discovery_admission_policy_invalid");
    const allowedRuleKeys = rule.max_postings_per_board === undefined ? expectedRuleKeys :
      [...expectedRuleKeys, "max_postings_per_board"].sort();
    if (rule.max_postings_per_board !== undefined && (!Number.isInteger(rule.max_postings_per_board) ||
        Number(rule.max_postings_per_board) < 1 || Number(rule.max_postings_per_board) > 2000)) {
      throw new Error("discovery_admission_policy_invalid");
    }
    if (canonicalJson(ruleKeys) !== canonicalJson(allowedRuleKeys) ||
        rule.api_scope !== "canonical_public_job_postings" || rule.api_origin !== originTemplate.api ||
        robotsValue !== originTemplate.robots ||
        !terms || rule.redistribution !== "metadata_only" ||
        canonicalJson(rule.permitted_fields) !== canonicalJson(METADATA_FIELDS) ||
        rule.evidence_rule !== ADMISSION_EVIDENCE_RULE || typeof rule.max_rps !== "number" ||
        rule.max_rps <= 0 || rule.max_rps > 0.5 || rule.honor_retry_after !== true) {
      throw new Error("discovery_admission_policy_invalid");
    }
    normalizedRules[provider] = {
      api_scope: "canonical_public_job_postings",
      api_origin: originTemplate.api,
      robots_url: robotsValue,
      terms_url: terms,
      redistribution: "metadata_only",
      permitted_fields: [...METADATA_FIELDS],
      evidence_rule: ADMISSION_EVIDENCE_RULE,
      max_rps: rule.max_rps,
      honor_retry_after: true,
      ...(rule.max_postings_per_board === undefined ? {} : { max_postings_per_board: Number(rule.max_postings_per_board) }),
    };
  }
  const launchProviders = input.refresh_launch_providers;
  if (launchProviders !== undefined && (!Array.isArray(launchProviders) || !launchProviders.length ||
      new Set(launchProviders).size !== launchProviders.length ||
      !launchProviders.every((provider) => providers.includes(provider as AtsProvider) &&
        normalizedRules[provider as AtsProvider]?.max_postings_per_board !== undefined))) {
    throw new Error("discovery_admission_policy_invalid");
  }
  return {
    version: DISCOVERY_ADMISSION_POLICY_VERSION,
    max_admissions_per_cycle: Number(input.max_admissions_per_cycle),
    minimum_us_eligible_jobs: 1,
    permitted_sources: [...input.permitted_sources as string[]].sort(),
    permitted_providers: providers,
    provider_rules: normalizedRules,
    ...(launchProviders === undefined ? {} : { refresh_launch_providers: [...launchProviders as AtsProvider[]].sort() }),
  };
}

/** Store a reviewer-approved policy and select its checksum; admission stays disabled. */
export async function grantDiscoveryAdmissionPolicy(
  driver: D1Driver,
  policyInput: unknown,
  approvedBy: string,
  approvedAt: string,
): Promise<string> {
  const policy = validateAdmissionPolicy(policyInput);
  if (!approvedBy.trim() || !Number.isFinite(Date.parse(approvedAt))) throw new Error("discovery_policy_approval_invalid");
  const sources = await loadReviewedSourceReceipts(driver, policy.permitted_sources);
  if (sources.refusals.length || sources.receipts.length !== policy.permitted_sources.length ||
      sources.receipts.some((receipt) => receipt.access_mode !== "public_page" ||
        typeof receipt.reviewed_at !== "string" || Date.parse(receipt.reviewed_at) > Date.parse(approvedAt))) {
    throw new Error("discovery_policy_source_receipt_unavailable");
  }
  const policyJson = canonicalJson(policy);
  const hash = await sha256(policyJson);
  await driver.run(
    `INSERT INTO discovery_policy_grants (policy_sha256, policy_version, policy_json, approved_by, approved_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(policy_sha256) DO UPDATE SET approved_by=excluded.approved_by,
       approved_at=excluded.approved_at, revoked_at=NULL`,
    [hash, policy.version, policyJson, approvedBy.trim(), approvedAt],
  );
  await driver.run(
    "UPDATE discovery_control SET admission_policy_sha256=?, updated_at=? WHERE id=1",
    [hash, approvedAt],
  );
  return hash;
}

/** Persist a fully permission-reviewed board receipt; this is a local review action, never an inferred approval. */
export async function storeReviewedDiscoveryBoardReceipt(
  driver: D1Driver,
  input: unknown,
  reviewedBy: string,
  reviewedAt: string,
): Promise<string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("discovery_board_receipt_invalid");
  const receipt = input as Record<string, unknown>;
  const provider = String(receipt.provider ?? "") as AtsProvider;
  const boardId = String(receipt.board_id ?? "");
  const employer = typeof receipt.employer === "string" ? receipt.employer.trim() : "";
  const domain = normalizeDomain(receipt.domain);
  const careersUrl = httpsUrl(receipt.careers_url);
  const permission = receipt.permission && typeof receipt.permission === "object"
    ? receipt.permission as Record<string, unknown> : {};
  const rateLimit = receipt.rate_limit && typeof receipt.rate_limit === "object"
    ? receipt.rate_limit as Record<string, unknown> : {};
  const robotsUrl = httpsUrl(permission.robots_url);
  const termsUrl = httpsUrl(permission.terms_url);
  const permissionReviewedAt = String(permission.reviewed_at ?? "");
  const permissionReviewedBy = typeof permission.reviewed_by === "string" ? permission.reviewed_by.trim() : "";
  if (!AUTOMATED_PROVIDERS.includes(provider) || !boardId || !employer || !domain || !careersUrl ||
      receipt.review_status !== "approved" || permission.access_mode !== "public_page" ||
      !robotsUrl || !termsUrl || !permissionReviewedBy || !Number.isFinite(Date.parse(permissionReviewedAt)) ||
      !["attribution", "metadata_only"].includes(String(receipt.redistribution)) ||
      typeof rateLimit.max_rps !== "number" || rateLimit.max_rps <= 0 || rateLimit.max_rps > 10 ||
      rateLimit.honor_retry_after !== true || !reviewedBy.trim() || !Number.isFinite(Date.parse(reviewedAt))) {
    throw new Error("discovery_board_receipt_incomplete_or_unapproved");
  }
  let endpoint: string;
  try { endpoint = canonicalEndpoint(provider, boardId); } catch { throw new Error("discovery_board_receipt_identity_invalid"); }
  if (new URL(endpoint).protocol !== "https:") throw new Error("discovery_board_receipt_identity_invalid");
  const fullReceipt = { ...receipt, domain, careers_url: careersUrl, provider, board_id: boardId };
  const receiptJson = canonicalJson(fullReceipt);
  const receiptHash = await sha256(receiptJson);
  await driver.run(
    `INSERT INTO discovery_board_receipts
       (provider, board_id, employer, domain, careers_url, receipt_json, receipt_sha256,
        receipt_origin, reviewed_by, reviewed_at, review_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'discovery_review', ?, ?, 'approved')
     ON CONFLICT(provider, board_id) DO UPDATE SET employer=excluded.employer, domain=excluded.domain,
       careers_url=excluded.careers_url, receipt_json=excluded.receipt_json,
       receipt_sha256=excluded.receipt_sha256, receipt_origin='discovery_review', policy_sha256='',
       reviewed_by=excluded.reviewed_by, reviewed_at=excluded.reviewed_at,
       review_status='approved'`,
    [provider, boardId, employer, domain, careersUrl, receiptJson, receiptHash, reviewedBy.trim(), reviewedAt],
  );
  return receiptHash;
}

function normalizeDomain(value: unknown): string {
  if (typeof value !== "string") return "";
  const domain = value.trim().toLowerCase().replace(/\.$/, "");
  if (!domain || domain.includes("/") || domain.includes(":") || domain.includes("@")) return "";
  return domain;
}

function httpsUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && (parsed.port === "" || parsed.port === "443") &&
      !parsed.username && !parsed.password && parsed.hostname && !parsed.hostname.endsWith(".")
      ? parsed.href : "";
  } catch { return ""; }
}

type ActiveAdmissionPolicy = {
  policy: DiscoveryAdmissionPolicy | null;
  state: AdmissionResult["policy_state"];
  policyHash: string;
  approvedBy: string;
  approvedAt: string;
};

async function readActivePolicy(driver: D1Driver): Promise<ActiveAdmissionPolicy> {
  const [control] = await driver.query<{ admission_enabled: number; stopped: number; admission_policy_sha256: string }>(
    "SELECT admission_enabled, stopped, admission_policy_sha256 FROM discovery_control WHERE id=1",
  );
  if (!control || Number(control.admission_enabled) !== 1 || Number(control.stopped) === 1) {
    return { policy: null, state: "disabled", policyHash: "", approvedBy: "", approvedAt: "" };
  }
  const hash = String(control.admission_policy_sha256 ?? "");
  if (!/^[a-f0-9]{64}$/.test(hash)) return { policy: null, state: "missing_grant", policyHash: "", approvedBy: "", approvedAt: "" };
  const [grant] = await driver.query<{ policy_version: string; policy_json: string; approved_by: string; approved_at: string; revoked_at: string | null }>(
    "SELECT policy_version, policy_json, approved_by, approved_at, revoked_at FROM discovery_policy_grants WHERE policy_sha256=?",
    [hash],
  );
  if (!grant || grant.revoked_at || !String(grant.approved_by).trim() || !Number.isFinite(Date.parse(grant.approved_at))) {
    return { policy: null, state: "missing_grant", policyHash: "", approvedBy: "", approvedAt: "" };
  }
  try {
    const policy = validateAdmissionPolicy(JSON.parse(grant.policy_json));
    if (policy.version !== grant.policy_version || await sha256(canonicalJson(policy)) !== hash) {
      return { policy: null, state: "missing_grant", policyHash: "", approvedBy: "", approvedAt: "" };
    }
    return { policy, state: "active", policyHash: hash, approvedBy: String(grant.approved_by), approvedAt: grant.approved_at };
  } catch {
    return { policy: null, state: "missing_grant", policyHash: "", approvedBy: "", approvedAt: "" };
  }
}

export async function verifyCanonicalBoard(
  board: Pick<ApprovedManifestBoard, "provider" | "board_id">,
  providerRule: ProviderAdmissionRule,
  allowance: NetworkAllowance,
  observedAt: string,
  ensureActive: AdmissionSafetyCheck = async () => undefined,
  sharedTransport?: ReturnType<typeof createHttpTransport>,
  hostPacer: typeof paceReviewedHost = paceReviewedHost,
): Promise<BoardVerification> {
  const endpoint = canonicalEndpoint(board.provider, board.board_id);
  const host = new URL(endpoint).hostname.toLowerCase();
  const timeoutMs = Math.max(1, Math.min(15_000, allowance.maxRuntimeMs));
  if (new URL(endpoint).origin !== new URL(providerOriginForBoard(board.provider, board.board_id)).origin) {
    throw new Error("discovery_verification_scope_mismatch");
  }
  const transport = sharedTransport ?? createHttpTransport({
    allowedHosts: [host],
    userAgent: CANONICAL_VERIFIER_USER_AGENT,
    minIntervalMs: 0,
    maxRequests: allowance.maxRequests,
    maxTotalBytes: allowance.maxBytes,
    maxResponseBytes: Math.min(10_000_000, allowance.maxBytes),
    timeoutMs,
    maxRedirects: 0,
  });
  const initialRequests = transport.requests.length;
  const initialBytes = transport.bytesRead ?? 0;
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method && init.method.toUpperCase() !== "GET") throw new Error("discovery_verification_method_refused");
    const url = input instanceof Request ? new URL(input.url) : new URL(String(input));
    if (url.origin !== new URL(providerOriginForBoard(board.provider, board.board_id)).origin || url.hostname.toLowerCase() !== host) {
      throw new Error("discovery_verification_scope_mismatch");
    }
    const beforeRequests = transport.requests.length - initialRequests;
    const beforeBytes = (transport.bytesRead ?? initialBytes) - initialBytes;
    await ensureActive(beforeRequests + 1, beforeBytes);
    if (board.provider === "workable") await paceCanonicalProviderRequest(board.provider, fetch);
    await hostPacer(host, providerRule.max_rps);
    await ensureActive(beforeRequests + 1, beforeBytes);
    const response = await transport.get(url.href);
    await ensureActive(transport.requests.length - initialRequests, (transport.bytesRead ?? initialBytes) - initialBytes);
    return new Response(response.body || null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof fetch;
  try {
    const result = await fetchCanonicalBoard(board.provider, board.board_id, fetcher, timeoutMs);
    if (providerRule.max_postings_per_board !== undefined && result.jobs.length > providerRule.max_postings_per_board) {
      throw new Error("canonical_board_posting_limit_exceeded");
    }
    return {
      verified: result.complete && result.jobs.length >= 1,
      endpoint,
      jobs: result.jobs.length,
      requests: transport.requests.length - initialRequests,
      bytes: (transport.bytesRead ?? initialBytes) - initialBytes,
      observed_at: observedAt,
      ...(result.jobs.length < 1 ? { error: "canonical_board_has_no_us_eligible_open_jobs" } : {}),
    };
  } catch (error) {
    const requests = transport.requests.length - initialRequests;
    const bytes = (transport.bytesRead ?? initialBytes) - initialBytes;
    const http = error instanceof CanonicalHttpError ? error : null;
    return {
      verified: false,
      endpoint,
      jobs: 0,
      requests,
      bytes,
      observed_at: observedAt,
      ...(http ? {
        status: http.status,
        retry_after_ms: http.retryAfterMs,
        failure_kind: http.status === 401 || http.status === 403 ? "permission_denied" :
          http.status === 429 ? "rate_limited" : "transient",
      } : { failure_kind: "transient" as const }),
      error: String(error instanceof Error ? error.message : error).slice(0, 240),
    };
  }
}

function officialEmployerEvidence(evidence: Record<string, unknown>, domain: string): string {
  const links = Array.isArray(evidence.links) ? evidence.links : [];
  for (const value of links) {
    const link = httpsUrl(value);
    if (!link) continue;
    const url = new URL(link);
    const host = url.hostname.toLowerCase();
    if (host === domain || host.endsWith(`.${domain}`)) return url.href;
  }
  return "";
}

async function savePolicyDerivedBoardReceipt(
  driver: D1Driver,
  candidate: AdmissionCandidate,
  domain: string,
  officialEmployerUrl: string,
  manifestSector: string,
  sourceKind: string,
  sourceReceiptHash: string,
  policy: DiscoveryAdmissionPolicy,
  policyHash: string,
  approvedBy: string,
  approvedAt: string,
  verification: BoardVerification,
): Promise<{ receipt: ManifestBoard; receiptHash: string } | null> {
  const provider = candidate.provider as AtsProvider;
  const rule = policy.provider_rules[provider];
  if (!rule || !isManifestSector(manifestSector)) return null;
  const receipt: ManifestBoard & { policy_derivation?: Record<string, unknown> } = {
    employer: candidate.employer,
    domain,
    sector: manifestSector,
    sector_basis: "source_stated",
    careers_url: candidate.careers_url,
    provider,
    board_id: candidate.board_id,
    review_status: "approved",
    permission: {
      access_mode: "public_page",
      robots_url: providerRobotsForBoard(provider, candidate.board_id),
      terms_url: rule.terms_url,
      reviewed_by: approvedBy,
      reviewed_at: approvedAt,
      policy_sha256: policyHash,
      api_scope: rule.api_scope,
      rights_scope: rule.redistribution,
      evidence_rule: rule.evidence_rule,
    },
    redistribution: rule.redistribution,
    rate_limit: { max_rps: rule.max_rps, honor_retry_after: rule.honor_retry_after },
    discovery: {
      kind: sourceKind,
      evidence_url: officialEmployerUrl,
      source_id: candidate.source_id,
    },
    policy_derivation: {
      policy_version: policy.version,
      policy_sha256: policyHash,
      source_receipt_sha256: sourceReceiptHash,
      official_employer_url: officialEmployerUrl,
      verified_endpoint: verification.endpoint,
      verified_jobs: verification.jobs,
      verified_at: verification.observed_at,
    },
  };
  const receiptJson = canonicalJson(receipt);
  const receiptHash = await sha256(receiptJson);
  await driver.run(
    `INSERT INTO discovery_board_receipts
       (provider, board_id, employer, domain, careers_url, receipt_json, receipt_sha256,
        receipt_origin, policy_sha256, reviewed_by, reviewed_at, review_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'admission_policy', ?, ?, ?, 'approved')
     ON CONFLICT(provider, board_id) DO UPDATE SET
       employer=excluded.employer, domain=excluded.domain, careers_url=excluded.careers_url,
       receipt_json=excluded.receipt_json, receipt_sha256=excluded.receipt_sha256,
       receipt_origin='admission_policy', policy_sha256=excluded.policy_sha256,
       reviewed_by=excluded.reviewed_by, reviewed_at=excluded.reviewed_at, review_status='approved'
     WHERE discovery_board_receipts.receipt_origin='admission_policy'`,
    [provider, candidate.board_id, candidate.employer, domain, candidate.careers_url, receiptJson,
      receiptHash, policyHash, approvedBy, verification.observed_at],
  );
  const [stored] = await driver.query<{
    receipt_json: string; receipt_sha256: string; receipt_origin: string; policy_sha256: string;
    review_status: string; domain: string;
  }>(`SELECT receipt_json, receipt_sha256, receipt_origin, policy_sha256, review_status, domain
      FROM discovery_board_receipts WHERE provider=? AND board_id=?`, [provider, candidate.board_id]);
  if (!stored || stored.review_status !== "approved" || stored.receipt_origin !== "admission_policy" ||
      stored.policy_sha256 !== policyHash || normalizeDomain(stored.domain) !== domain ||
      await sha256(canonicalJson(JSON.parse(stored.receipt_json))) !== stored.receipt_sha256) return null;
  return { receipt: JSON.parse(stored.receipt_json) as ManifestBoard, receiptHash: stored.receipt_sha256 };
}

function retryDate(now: string, delayMs: number): string {
  const base = Date.parse(now);
  if (!Number.isFinite(base)) throw new Error("discovery_admission_time_invalid");
  return new Date(base + delayMs).toISOString();
}

export async function admitVerifiedCandidates(
  driver: D1Driver,
  now: string,
  allowance: NetworkAllowance,
  options: {
    verify?: CandidateBoardVerifier;
    ensureActive?: AdmissionSafetyCheck;
    maxHostRequestsPerSecond?: number;
    verificationTransport?: NonNullable<Parameters<CandidateBoardVerifier>[5]>;
    verificationHostPacer?: NonNullable<Parameters<CandidateBoardVerifier>[6]>;
  } = {},
): Promise<AdmissionResult> {
  const result: AdmissionResult = {
    admissions: [], requests: 0, bytes: 0, verified_candidates: 0, rejected_candidates: 0,
    waiting_for_receipt: 0, policy_state: "disabled",
  };
  const active = await readActivePolicy(driver);
  result.policy_state = active.state;
  if (!active.policy) return result;
  const policy = active.policy;
  const policyHash = active.policyHash;
  const launchRegistryIndex = await loadLaunchRegistryIndex(driver);
  const [control] = await driver.query<{ admission_candidate_cursor: string }>(
    "SELECT admission_candidate_cursor FROM discovery_control WHERE id=1",
  );
  const sourcePlaceholders = policy.permitted_sources.map(() => "?").join(",");
  const providerPlaceholders = policy.permitted_providers.map(() => "?").join(",");
  const candidates = await driver.query<AdmissionCandidate>(
    `SELECT c.candidate_id, c.source_id, c.evidence_url, c.employer, c.domain, c.sector, c.provider, c.board_id,
            c.careers_url, c.evidence_json, c.verification_attempts
     FROM discovery_candidates AS c
     WHERE c.admission_state='awaiting_receipt' AND c.resolution_state='resolved'
       AND c.provider IN (${providerPlaceholders}) AND c.source_id IN (${sourcePlaceholders})
       AND (c.verification_retry_at IS NULL OR c.verification_retry_at<=?)
       AND NOT EXISTS (SELECT 1 FROM discovery_admission_denials AS denial
         WHERE denial.provider=c.provider AND denial.board_id=c.board_id AND denial.source_id=c.source_id)
     ORDER BY CASE WHEN c.candidate_id>? THEN 0 ELSE 1 END, c.candidate_id
     LIMIT ?`,
    [...policy.permitted_providers, ...policy.permitted_sources, now, control?.admission_candidate_cursor ?? "", policy.max_admissions_per_cycle],
  );
  const started = performance.now();
  const ensureActive = async (requestDelta = 0, byteDelta = 0) => {
    await options.ensureActive?.(result.requests + requestDelta, result.bytes + byteDelta);
    const [state] = await driver.query<{ automation_enabled: number; admission_enabled: number; stopped: number; admission_policy_sha256: string }>(
      "SELECT automation_enabled, admission_enabled, stopped, admission_policy_sha256 FROM discovery_control WHERE id=1",
    );
    if (!state || Number(state.automation_enabled) !== 1 || Number(state.admission_enabled) !== 1 ||
        Number(state.stopped) === 1 || String(state.admission_policy_sha256) !== policyHash) {
      throw new Error("discovery_admission_stop_requested");
    }
    if (performance.now() - started >= allowance.maxRuntimeMs ||
        result.requests + requestDelta > allowance.maxRequests || result.bytes + byteDelta > allowance.maxBytes) {
      throw new Error("discovery_admission_budget_exhausted");
    }
  };
  const verifiedHosts = [...new Set(candidates.map((candidate) =>
    new URL(canonicalEndpoint(candidate.provider as AtsProvider, candidate.board_id)).hostname.toLowerCase(),
  ))];
  const sharedTransport = options.verify ? undefined : options.verificationTransport ?? createHttpTransport({
    allowedHosts: verifiedHosts,
    userAgent: CANONICAL_VERIFIER_USER_AGENT,
    minIntervalMs: 0,
    maxRequests: allowance.maxRequests,
    maxTotalBytes: allowance.maxBytes,
    maxResponseBytes: Math.min(10_000_000, allowance.maxBytes),
    timeoutMs: Math.max(1, Math.min(15_000, allowance.maxRuntimeMs)),
    maxRedirects: 0,
  });
  for (const candidate of candidates) {
    await ensureActive();
    // Advancing the durable cursor before work gives later eligible rows a turn
    // even if one candidate fails, cools down, or the worker exits mid-slice.
    await driver.run("UPDATE discovery_control SET admission_candidate_cursor=?, updated_at=? WHERE id=1",
      [candidate.candidate_id, now]);
    const provider = candidate.provider as AtsProvider;
    const policyRule = policy.provider_rules[provider];
    if (!policyRule || !policy.permitted_sources.includes(candidate.source_id)) {
      await driver.run("UPDATE discovery_candidates SET admission_state='not_eligible' WHERE candidate_id=?", [candidate.candidate_id]);
      result.rejected_candidates += 1;
      continue;
    }
    if (requiresSourceAttribution(candidate.source_id) &&
        !sourceAttribution(candidate.source_id, candidate.evidence_url)) {
      await driver.run("UPDATE discovery_candidates SET admission_state=\'refused\' WHERE candidate_id=?", [candidate.candidate_id]);
      result.rejected_candidates += 1;
      continue;
    }
    const domain = normalizeDomain(candidate.domain);
    if (!domain || launchRegistryContains(launchRegistryIndex, domain, candidate.employer)) {
      await driver.run("UPDATE discovery_candidates SET admission_state='not_eligible' WHERE candidate_id=?", [candidate.candidate_id]);
      result.rejected_candidates += 1;
      continue;
    }
    const evidence = parseEvidence(candidate.evidence_json);
    const officialUrl = officialEmployerEvidence(evidence, domain);
    const leadPayload = evidence.lead_payload && typeof evidence.lead_payload === "object" &&
      !Array.isArray(evidence.lead_payload) ? evidence.lead_payload as Record<string, unknown> : {};
    const directoryPermitted = policy.permitted_sources.includes(WIKIDATA_EMPLOYER_SOURCE_ID);
    const manifestSectorEvidence = directoryPermitted
      ? await deriveEmployerManifestSectorEvidence(driver, leadPayload, domain, policy.permitted_sources)
      : null;
    const jobSectorEvidence = directoryPermitted
      ? await deriveJobSectorEvidence(driver, leadPayload, domain, policy.permitted_sources)
      : null;
    const manifestSector = isManifestSector(candidate.sector)
      ? candidate.sector
      : manifestSectorEvidence?.sector ?? "";
    if (!officialUrl || !isManifestSector(manifestSector) ||
        (isManifestSector(candidate.sector) && manifestSectorEvidence && manifestSectorEvidence.sector !== candidate.sector)) {
      result.waiting_for_receipt += 1;
      continue;
    }
    const [known] = await driver.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM board_sources WHERE (provider=? AND board_id=?)
       OR (domain<>'' AND lower(domain)=?)`, [provider, candidate.board_id, domain],
    );
    if (Number(known?.n ?? 0) > 0) {
      await driver.run("UPDATE discovery_candidates SET admission_state='not_eligible' WHERE candidate_id=?", [candidate.candidate_id]);
      result.rejected_candidates += 1;
      continue;
    }
    const sourceResult = await loadReviewedSourceReceipts(driver, [candidate.source_id]);
    if (sourceResult.refusals.length || !sourceResult.receipts.length || sourceResult.receipts[0]?.access_mode !== "public_page") {
      result.rejected_candidates += 1;
      continue;
    }
    const [sourceReceiptRow] = await driver.query<{ receipt_sha256: string }>(
      "SELECT receipt_sha256 FROM discovery_source_receipts WHERE source_id=?", [candidate.source_id],
    );
    if (!sourceReceiptRow?.receipt_sha256) {
      result.rejected_candidates += 1;
      continue;
    }
    const [denial] = await driver.query<{ http_status: number }>(
      "SELECT http_status FROM discovery_admission_denials WHERE provider=? AND board_id=? AND source_id=?",
      [provider, candidate.board_id, candidate.source_id],
    );
    if (denial) {
      await driver.run("UPDATE discovery_candidates SET admission_state='refused', verification_state='failed' WHERE candidate_id=?",
        [candidate.candidate_id]);
      result.rejected_candidates += 1;
      continue;
    }
    const verificationHost = new URL(canonicalEndpoint(provider, candidate.board_id)).hostname.toLowerCase();
    const [cooldown] = await driver.query<{ cooldown_until: string }>(
      "SELECT cooldown_until FROM discovery_host_cooldowns WHERE hostname=?",
      [verificationHost],
    );
    if (cooldown && cooldown.cooldown_until > now) {
      await driver.run(
        "UPDATE discovery_candidates SET verification_retry_at=? WHERE candidate_id=? AND admission_state='awaiting_receipt'",
        [cooldown.cooldown_until, candidate.candidate_id],
      );
      result.waiting_for_receipt += 1;
      continue;
    }
    const [storedReceipt] = await driver.query<{
      receipt_json: string; receipt_sha256: string; receipt_origin: string; policy_sha256: string;
      review_status: string; provider: string; board_id: string; domain: string;
    }>(`SELECT receipt_json, receipt_sha256, receipt_origin, policy_sha256, review_status, provider, board_id, domain
       FROM discovery_board_receipts WHERE provider=? AND board_id=?`, [provider, candidate.board_id]);
    let boardJson: ManifestBoard | null = null;
    let boardReceiptHash = "";
    if (storedReceipt) {
      let storedValid = false;
      try {
        storedValid = storedReceipt.review_status === "approved" && storedReceipt.provider === provider &&
          storedReceipt.board_id === candidate.board_id && normalizeDomain(storedReceipt.domain) === domain &&
          await sha256(canonicalJson(JSON.parse(storedReceipt.receipt_json))) === storedReceipt.receipt_sha256;
        if (storedValid) boardJson = JSON.parse(storedReceipt.receipt_json) as ManifestBoard;
      } catch { storedValid = false; }
      if (!storedValid || (storedReceipt.receipt_origin !== "discovery_review" &&
          !(storedReceipt.receipt_origin === "admission_policy" && storedReceipt.policy_sha256 === policyHash))) {
        if (storedReceipt.receipt_origin !== "admission_policy") {
          result.waiting_for_receipt += 1;
          continue;
        }
        boardJson = null;
      } else if (boardJson?.permission?.access_mode !== "public_page") {
        result.waiting_for_receipt += 1;
        continue;
      } else {
        boardReceiptHash = storedReceipt.receipt_sha256;
      }
    }
    const rateLimit = boardJson?.rate_limit;
    const effectiveRule: ProviderAdmissionRule = {
      ...policyRule,
      max_rps: Math.min(policyRule.max_rps,
        typeof rateLimit?.max_rps === "number" ? rateLimit.max_rps : policyRule.max_rps,
        options.maxHostRequestsPerSecond ?? 1),
    };
    const remaining: NetworkAllowance = {
      maxRequests: Math.max(0, allowance.maxRequests - result.requests),
      maxBytes: Math.max(0, allowance.maxBytes - result.bytes),
      maxRuntimeMs: Math.max(1, allowance.maxRuntimeMs - (performance.now() - started)),
    };
    const verification = await (options.verify ?? verifyCanonicalBoard)(
      { provider, board_id: candidate.board_id }, effectiveRule, remaining, now, ensureActive, sharedTransport,
      options.verificationHostPacer,
    );
    result.requests += verification.requests;
    result.bytes += verification.bytes;
    await ensureActive();
    if (!verification.verified || verification.jobs < policy.minimum_us_eligible_jobs) {
      evidence.verification = verification;
      const nextAttempt = Number(candidate.verification_attempts ?? 0) + 1;
      if (verification.failure_kind === "permission_denied" && (verification.status === 401 || verification.status === 403)) {
        await driver.run(
          `INSERT INTO discovery_admission_denials (provider, board_id, source_id, http_status, denied_at, policy_sha256, evidence_json)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider, board_id, source_id) DO UPDATE SET
             http_status=excluded.http_status, denied_at=excluded.denied_at, policy_sha256=excluded.policy_sha256,
             evidence_json=excluded.evidence_json`,
          [provider, candidate.board_id, candidate.source_id, verification.status, now, policyHash, canonicalJson(evidence)],
        );
        await driver.run(
          `UPDATE discovery_candidates SET verification_state='failed', admission_state='refused',
             verification_retry_at=NULL WHERE provider=? AND board_id=? AND source_id=? AND admission_state='awaiting_receipt'`,
          [provider, candidate.board_id, candidate.source_id],
        );
        await driver.run(
          `UPDATE discovery_candidates SET verification_attempts=?,
             evidence_json=? WHERE candidate_id=?`,
          [nextAttempt, canonicalJson({ ...evidence, refusal: "canonical_api_auth_or_permission_denied" }), candidate.candidate_id],
        );
        result.rejected_candidates += 1;
        continue;
      }
      let delayMs = Math.min(60 * 60 * 1_000, 60_000 * 2 ** Math.min(6, Math.max(0, nextAttempt - 1)));
      if (verification.failure_kind === "rate_limited") {
        delayMs = Math.max(delayMs, verification.retry_after_ms ?? 60_000);
        if (!setReviewedHostCooldown(new URL(verification.endpoint).hostname, delayMs)) {
          await driver.run(
            `UPDATE discovery_candidates SET verification_state='failed', admission_state='refused',
               verification_attempts=?, verification_retry_at=NULL, evidence_json=? WHERE candidate_id=?`,
            [nextAttempt, canonicalJson({ ...evidence, refusal: "retry_after_exceeds_six_hour_bound" }), candidate.candidate_id],
          );
          result.rejected_candidates += 1;
          continue;
        }
        const cooldownUntil = retryDate(now, delayMs);
        await driver.run(
          `INSERT INTO discovery_host_cooldowns (hostname, cooldown_until, http_status, observed_at, policy_sha256)
           VALUES (?, ?, 429, ?, ?) ON CONFLICT(hostname) DO UPDATE SET
             cooldown_until=CASE WHEN excluded.cooldown_until>discovery_host_cooldowns.cooldown_until
               THEN excluded.cooldown_until ELSE discovery_host_cooldowns.cooldown_until END,
             http_status=429, observed_at=excluded.observed_at, policy_sha256=excluded.policy_sha256`,
          [new URL(verification.endpoint).hostname.toLowerCase(), cooldownUntil, now, policyHash],
        );
      }
      const terminalCooldown = delayMs > 6 * 60 * 60 * 1_000;
      await driver.run(
        `UPDATE discovery_candidates SET verification_state='failed', admission_state=?,
           verification_attempts=?, verification_retry_at=?, evidence_json=? WHERE candidate_id=?`,
        [terminalCooldown ? "refused" : "awaiting_receipt", nextAttempt,
          terminalCooldown ? null : retryDate(now, delayMs), canonicalJson({
            ...evidence, ...(terminalCooldown ? { refusal: "verification_cooldown_requires_review" } : {}),
          }), candidate.candidate_id],
      );
      if (terminalCooldown) result.rejected_candidates += 1;
      else result.waiting_for_receipt += 1;
      continue;
    }
    if (!boardJson) {
      const derived = await savePolicyDerivedBoardReceipt(
        driver, candidate, domain, officialUrl, manifestSector, String(sourceResult.receipts[0]!.kind),
        sourceReceiptRow.receipt_sha256, policy, policyHash, active.approvedBy, active.approvedAt, verification,
      );
      if (!derived) {
        result.waiting_for_receipt += 1;
        continue;
      }
      boardJson = derived.receipt;
      boardReceiptHash = derived.receiptHash;
    }
    await ensureActive();
    const admissionReceipt = {
      board_receipt: boardJson,
      board_receipt_sha256: boardReceiptHash,
      source_receipt_sha256: sourceReceiptRow.receipt_sha256,
      policy_version: policy.version,
      policy_sha256: policyHash,
      official_employer_url: officialUrl,
      ...(manifestSectorEvidence ? { employer_manifest_sector_evidence: manifestSectorEvidence } : {}),
      ...(jobSectorEvidence ? { job_sector_evidence: jobSectorEvidence } : {}),
      verification,
    };
    const admissionJson = canonicalJson(admissionReceipt);
    const admissionHash = await sha256(admissionJson);
    const inserted = await driver.run(
      `INSERT OR IGNORE INTO discovery_admissions
         (provider, board_id, employer_domain, cohort, source_id, receipt_json, receipt_sha256, policy_version, admitted_at)
       SELECT ?, ?, ?, 'net_new', ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM discovery_launch_registry AS launch
         WHERE (launch.domain_key<>'' AND launch.domain_key=lower(?)) OR launch.employer_key=lower(trim(?)))
         AND EXISTS (SELECT 1 FROM discovery_control WHERE id=1 AND automation_enabled=1
           AND admission_enabled=1 AND stopped=0 AND admission_policy_sha256=?)`,
      [provider, candidate.board_id, domain, candidate.source_id, admissionJson, admissionHash,
        policy.version, now, domain, candidate.employer, policyHash],
    );
    if (inserted.changes !== 1) {
      result.rejected_candidates += 1;
      continue;
    }
    evidence.verification = verification;
    evidence.board_receipt_sha256 = boardReceiptHash;
    evidence.policy_sha256 = policyHash;
    evidence.official_employer_url = officialUrl;
    await driver.run(
      `UPDATE discovery_candidates SET verification_state='verified', admission_state='admitted',
         verification_attempts=verification_attempts+1, verification_retry_at=NULL, evidence_json=?
       WHERE candidate_id=? AND admission_state='awaiting_receipt'`,
      [canonicalJson(evidence), candidate.candidate_id],
    );
    result.admissions.push({ provider, board_id: candidate.board_id, employer_domain: domain, source_id: candidate.source_id });
    result.verified_candidates += 1;
  }
  return result;
}
function parseEvidence(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
