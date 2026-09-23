// manifest/validate.mjs — THE manifest validator (M2, decisions #29-#38).
//
// Plain Node ESM (no build step, no dependencies) because the contract's
// evidence line runs it directly:
//
//     node manifest/validate.mjs [--manifest manifest/boards.json]
//                                [--receipts manifest/receipts]
//                                [--transition <previous-manifest.json>]
//                                [--json] [--quiet]
//
// It READS ONLY. Every rejection is attributed to an entry and a field:
//
//     entry "Relativity Space" (relativityspace.com) field "permission.robots_url":
//       approved entries require a complete non-null permission receipt
//
// Exit code 0 = the manifest satisfies every rule; 1 = at least one error
// (warnings alone never fail the run).
//
// RULES ENFORCED (contract assertions in brackets):
//   * the file is a JSON array of entry objects;
//   * `employer` and `domain` are non-empty, the domain host-shaped;
//   * `sector` ∈ the 7-value manifest taxonomy — free text is rejected, never
//     bucketed into "other" [VAL-MAN-020]; `sector_basis` records the
//     provenance and an APPROVED entry may never lean on a non-authoritative
//     keyword hint;
//   * `provider` is null or one of the 8 buckets (7 ATS families + structured);
//     an unknown provider (e.g. "workday") is REJECTED, never coerced to
//     `structured`, and never silently dropped [VAL-MAN-025];
//   * `board_id` is null or passes the global sanitizer VERBATIM
//     /^[a-z0-9][a-z0-9._-]{0,119}$/i plus the ported per-provider constraints
//     (recruitee /^[a-z0-9-]+$/i, personio = the full personio host,
//     smartrecruiters /^[a-z0-9_-]{1,100}$/i) [VAL-MAN-015/024];
//   * provider/board_id are BOTH null or BOTH set, and `careers_url` is
//     consistent with them (host + slug) [VAL-MAN-016];
//   * `geography` carries the honest label ("US-eligible" AND the
//     global/unspecified-remote caveat); euphemisms like "remote-only" are
//     rejected [VAL-MAN-021];
//   * `permission` is complete and non-null (all 5 fields, enum access_mode) for
//     `approved` entries [VAL-MAN-017/023/036];
//   * `redistribution` ∈ {attribution, metadata_only} on EVERY entry, missing /
//     blank / unknown values are rejected and NEVER defaulted [VAL-MAN-018];
//   * `rate_limit` = {max_rps > 0 number, honor_retry_after boolean} on every
//     entry [VAL-MAN-019];
//   * `review_status` ∈ {approved, pending, retired}; a `pending` entry carries
//     NO committed resolution (provider AND board_id null) [VAL-MAN-014];
//   * `discovery` = {kind ∈ enum, evidence_url non-empty}; a bare domain root
//     with no hiring signal is REJECTED (the lane-breaker at the manifest
//     boundary) [VAL-MAN-022/026];
//   * `last_fetched_at` is null or an ISO timestamp, `last_status` is null or a
//     `board_runs` status;
//   * every `retired` entry has its written receipt
//     `manifest/receipts/retire-<board_id>-<YYYYMMDD>.md` naming the entry, the
//     decision, the reviewer and the date [VAL-MAN-028];
//   * approved identity is unique (no duplicate board_id/domain) [VAL-MAN-035].
//
// `--transition <previous.json>` additionally checks that the current manifest
// is a LEGAL transition from the previous one: entries are never silently
// absent, `pending → approved` needs a complete receipt, and any `→ retired`
// needs the written receipt file [VAL-MAN-027/028/043].
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MANIFEST_SECTORS = [
  "healthcare",
  "finance",
  "education",
  "manufacturing",
  "retail",
  "hospitality",
  "logistics",
];

export const MANIFEST_PROVIDERS = [
  "ashby",
  "greenhouse",
  "lever",
  "workable",
  "recruitee",
  "personio",
  "smartrecruiters",
  "structured",
];

export const DISCOVERY_KINDS = [
  "lca_filing",
  "sector_directory",
  "open_dataset",
  "cleared_index",
  "manual",
];

export const ACCESS_MODES = ["public_page", "awaiting_permission", "manual_import"];
export const REVIEW_STATUSES = ["approved", "pending", "retired"];
export const REDISTRIBUTION_SCOPES = ["attribution", "metadata_only"];
export const SECTOR_BASES = ["source_stated", "source_hint", "reviewed"];
export const BOARD_RUN_STATUSES = ["ok", "failed", "partial", "skipped", "quarantined"];

export const GEOGRAPHY_LABEL = "US-eligible postings, including global/unspecified remote";
export const RECEIPT_FIELDS = ["robots_url", "terms_url", "access_mode", "reviewed_by", "reviewed_at"];

/** Global board-id sanitizer, VERBATIM from the ported detection (decision #30). */
export const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/i;

/** Per-provider endpoint constraints (ported, decision #30). */
export const PROVIDER_BOARD_ID_PATTERNS = {
  recruitee: /^[a-z0-9-]+$/i,
  personio: /^[a-z0-9-]+\.jobs\.personio\.(?:de|com)$/i,
  smartrecruiters: /^[a-z0-9_-]{1,100}$/i,
};

const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const EUPHEMISM = /(remote[- ]only|verified\s+us\s+work|work\s+authorization\s+verified|guaranteed)/i;
const DEFAULT_MANIFEST = "manifest/boards.json";
const DEFAULT_RECEIPTS = "manifest/receipts";

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const isText = (value) => typeof value === "string" && value.trim().length > 0;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isIsoDate = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && /\d{4}-\d{2}-\d{2}/.test(value);

/** The entry's name for error attribution: employer, else domain, else index. */
function labelOf(entry, index) {
  if (isObject(entry)) {
    if (isText(entry.employer)) return `entry "${entry.employer}"`;
    if (isText(entry.domain)) return `entry "${entry.domain}"`;
  }
  return `entry #${index}`;
}

function entryRef(entry, index) {
  const domain = isObject(entry) && isText(entry.domain) ? ` (${entry.domain})` : "";
  return `${labelOf(entry, index)}${domain}`;
}

/** True for a URL that is only a host root (no path, no query, no fragment). */
export function isBareDomainRoot(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return path === "" && !parsed.search && !parsed.hash;
}

/**
 * Employer-name key used to keep one entry recognizable across a reviewer's
 * spelling correction. It mirrors `normalizeEmployerName` in
 * `src/discovery/leads.ts` (case, whitespace, edge punctuation) and then strips
 * a trailing domain-ish token, so a source's "Oscilar.com" and a reviewer's
 * "Oscilar" are the same employer. The drift pin in
 * `evals/manifest-validator.test.ts` keeps the two in step.
 */
export function nameKey(value) {
  return (typeof value === "string" ? value : "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.,;:!]+$/, "")
    .trim()
    .replace(/\.(com|io|ai|co|net|org|app|dev|health|systems|tech|site|xyz|bio|energy|space|finance)$/, "");
}

export function permissionGaps(permission) {
  const block = isObject(permission) ? permission : {};
  const gaps = [];
  for (const field of RECEIPT_FIELDS) {
    const value = block[field];
    if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
      gaps.push(`permission.${field}`);
    }
  }
  if (isText(block.access_mode) && !ACCESS_MODES.includes(block.access_mode) && !gaps.includes("permission.access_mode")) {
    gaps.push("permission.access_mode");
  }
  return gaps;
}

/** The written retirement receipt path for one board (decision #33). */
export function retirementReceiptPath(boardId, date = new Date()) {
  const stamp = date.toISOString().slice(0, 10).replace(/-/g, "");
  return join(DEFAULT_RECEIPTS, `retire-${boardId}-${stamp}.md`);
}

/** Find the written retirement receipt for a board id (any date stamp). */
export function findRetirementReceipt(boardId, receiptsDir) {
  let files = [];
  try {
    files = readdirSync(receiptsDir);
  } catch {
    return null;
  }
  const escaped = boardId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^retire-${escaped}-\\d{8}\\.md$`);
  return files.find((file) => pattern.test(file)) ?? null;
}

/**
 * A retirement receipt must name the entry, the decision, the reviewer and the
 * date — a file that merely exists is not a receipt.
 */
export function retirementReceiptGaps(text, entry) {
  const gaps = [];
  const haystack = text.toLowerCase();
  const names = [entry.board_id, entry.domain, entry.employer].filter(isText).map((v) => v.toLowerCase());
  if (!names.some((name) => haystack.includes(name))) gaps.push("names the entry");
  if (!/decision/.test(haystack)) gaps.push("states the decision");
  if (!/(reviewer|reviewed by)/.test(haystack)) gaps.push("names the reviewer");
  if (!/\d{4}-\d{2}-\d{2}/.test(text)) gaps.push("carries a date");
  if (!/(evidence|reason|observed|checked)/.test(haystack)) gaps.push("records the evidence");
  return gaps;
}

// ---------------------------------------------------------------------------
// entry validation
// ---------------------------------------------------------------------------

function checkBoardId(entry, field, errors, warnings) {
  const provider = entry.provider;
  const boardId = entry.board_id;
  if (boardId === null || boardId === undefined) return;
  if (typeof boardId !== "string" || !boardId.trim()) {
    errors.push(`${field}: board_id must be null or a non-empty string (got ${JSON.stringify(boardId)})`);
    return;
  }
  if (!BOARD_ID_PATTERN.test(boardId)) {
    errors.push(
      `${field}: board_id ${JSON.stringify(boardId)} fails the global sanitizer /^[a-z0-9][a-z0-9._-]{0,119}$/i` +
        (boardId.includes("/") || /^https?:/i.test(boardId) ? " (a URL is not a board id)" : ""),
    );
    return;
  }
  const constraint = PROVIDER_BOARD_ID_PATTERNS[provider];
  if (constraint && !constraint.test(boardId)) {
    errors.push(
      `${field}: board_id ${JSON.stringify(boardId)} violates the ${provider} endpoint constraint ${constraint}`,
    );
  }
}

/** careers_url ↔ provider/board_id consistency (VAL-MAN-016). */
export function careersUrlMismatch(entry) {
  const { provider, board_id: boardId, careers_url: careersUrl } = entry;
  if (!isText(provider) || !isText(boardId) || !isText(careersUrl)) return null;
  let url;
  try {
    url = new URL(careersUrl);
  } catch {
    return `careers_url ${JSON.stringify(careersUrl)} is not an absolute URL`;
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  const slug = (segments[0] ?? "").toLowerCase();
  const id = boardId.toLowerCase();
  const expect = (condition, description) =>
    condition ? null : `careers_url ${careersUrl} is not consistent with provider "${provider}" board_id "${boardId}" (${description})`;
  switch (provider) {
    case "ashby":
      return expect(host === "jobs.ashbyhq.com" && slug === id, "expected https://jobs.ashbyhq.com/<board_id>");
    case "greenhouse": {
      const embed = slug === "embed" && segments[1] === "job_board";
      const embedId = (url.searchParams.getAll("for")[0] ?? "").toLowerCase();
      if (embed) return expect(embedId === id, "expected the embedded job board to name the board_id");
      if (!["job-boards.greenhouse.io", "boards.greenhouse.io"].includes(host) || slug !== id) {
        return `careers_url ${careersUrl} is not consistent with provider "greenhouse" board_id "${boardId}" (expected https://job-boards.greenhouse.io/<board_id>)`;
      }
      // The board path itself, a posting path (/jobs/<id>) or a department
      // (/departments/<id>) are the real greenhouse shapes; anything else after
      // the slug (e.g. /<board_id>/embed/job_board) is not this board's URL.
      const rest = segments.slice(1);
      return expect(
        rest.length === 0 || rest[0] === "jobs" || rest[0] === "departments",
        "expected the board path, a posting path (/jobs/<id>), a department or the embed form",
      );
    }
    case "lever":
      return expect(host === "jobs.lever.co" && slug === id, "expected https://jobs.lever.co/<board_id>");
    case "workable":
      return expect(host === "apply.workable.com" && slug === id, "expected https://apply.workable.com/<board_id>/");
    case "recruitee":
      return expect(host === `${id}.recruitee.com`, "expected https://<board_id>.recruitee.com/");
    case "personio":
      return expect(host === id, "expected https://<board_id>/");
    case "smartrecruiters":
      return expect(
        ["jobs.smartrecruiters.com", "careers.smartrecruiters.com"].includes(host) && slug === id,
        "expected https://careers.smartrecruiters.com/<board_id>",
      );
    case "structured":
      return expect(
        host === id || host.endsWith(`.${id}`),
        "a structured board's careers_url must live on the employer's own domain (the board_id)",
      );
    default:
      return null;
  }
}

/**
 * Validate one entry. Returns { errors, warnings } — both attributed to the
 * entry and the field that failed.
 */
export function validateEntry(entry, index, options = {}) {
  const errors = [];
  const warnings = [];
  const ref = entryRef(entry, index);
  if (!isObject(entry)) {
    return { errors: [`${ref}: every manifest entry must be a JSON object`], warnings };
  }

  if (!isText(entry.employer)) errors.push(`${ref} field "employer": a non-empty employer name is required`);
  if (!isText(entry.domain)) {
    // A pending entry whose source never stated the employer's domain is
    // legitimate (its board link lives on the ATS host); an approved entry must
    // name the employer's own domain.
    if (entry.review_status === "approved") {
      errors.push(`${ref} field "domain": an approved entry requires the employer's own domain`);
    }
  } else if (!HOST_PATTERN.test(entry.domain.trim())) {
    errors.push(`${ref} field "domain": ${JSON.stringify(entry.domain)} is not a host-shaped domain`);
  }

  if (!isText(entry.sector) || !MANIFEST_SECTORS.includes(entry.sector)) {
    errors.push(
      `${ref} field "sector": ${JSON.stringify(entry.sector)} is not one of the 7 manifest sectors ` +
        `(${MANIFEST_SECTORS.join(", ")}) — free text is rejected, never bucketed into "other"`,
    );
  }
  if (entry.sector_basis !== undefined && !SECTOR_BASES.includes(entry.sector_basis)) {
    errors.push(`${ref} field "sector_basis": ${JSON.stringify(entry.sector_basis)} is not one of ${SECTOR_BASES.join(", ")}`);
  }
  // A non-authoritative keyword hint may sit on a PENDING entry (material for
  // the reviewer, exactly as lead intake records it), but an approved entry's
  // sector must be source-stated or reviewer-verified — never hint-derived.
  if (entry.review_status === "approved" && entry.sector_basis === "source_hint") {
    errors.push(
      `${ref} field "sector_basis": an approved entry's sector must be source-stated or reviewer-verified; ` +
        `"source_hint" is a non-authoritative keyword hint and is never a committed sector`,
    );
  }

  // provider / board_id
  if (entry.provider !== null && entry.provider !== undefined && !MANIFEST_PROVIDERS.includes(entry.provider)) {
    errors.push(
      `${ref} field "provider": ${JSON.stringify(entry.provider)} is not a supported provider ` +
        `(${MANIFEST_PROVIDERS.join(", ")}) — an unknown provider is never coerced to "structured"`,
    );
  }
  const providerSet = entry.provider !== null && entry.provider !== undefined;
  const boardSet = entry.board_id !== null && entry.board_id !== undefined;
  if (providerSet !== boardSet) {
    errors.push(
      `${ref} field "${providerSet ? "board_id" : "provider"}": provider and board_id must be set together ` +
        `(provider=${JSON.stringify(entry.provider)}, board_id=${JSON.stringify(entry.board_id)})`,
    );
  }
  checkBoardId(entry, `${ref} field "board_id"`, errors, warnings);

  if (!isText(entry.careers_url)) {
    errors.push(`${ref} field "careers_url": a non-empty careers URL is required`);
  } else if (!/^https:\/\//i.test(entry.careers_url)) {
    errors.push(`${ref} field "careers_url": ${JSON.stringify(entry.careers_url)} must be an absolute https URL`);
  } else {
    const mismatch = careersUrlMismatch(entry);
    if (mismatch) errors.push(`${ref} field "careers_url": ${mismatch}`);
  }

  // geography honesty (VAL-MAN-021)
  const geography = isText(entry.geography) ? entry.geography : "";
  if (!geography) {
    errors.push(`${ref} field "geography": the honest US-eligibility label is required (never omitted)`);
  } else if (!/US-eligible/i.test(geography)) {
    errors.push(`${ref} field "geography": ${JSON.stringify(geography)} does not carry the "US-eligible" label`);
  } else if (!/(global|unspecified)\b.*remote|remote.*(global|unspecified)/i.test(geography)) {
    errors.push(
      `${ref} field "geography": ${JSON.stringify(geography)} omits the global/unspecified-remote caveat`,
    );
  } else if (EUPHEMISM.test(geography)) {
    errors.push(`${ref} field "geography": ${JSON.stringify(geography)} uses a euphemism instead of the honest label`);
  }

  // redistribution — always explicit, never defaulted (VAL-MAN-018)
  if (entry.redistribution === undefined || entry.redistribution === null) {
    errors.push(
      `${ref} field "redistribution": missing — redistribution is its own reviewed field and is never defaulted`,
    );
  } else if (!REDISTRIBUTION_SCOPES.includes(entry.redistribution)) {
    errors.push(
      `${ref} field "redistribution": ${JSON.stringify(entry.redistribution)} is not one of ${REDISTRIBUTION_SCOPES.join(", ")}`,
    );
  }

  // rate_limit (VAL-MAN-019)
  const rate = entry.rate_limit;
  if (!isObject(rate)) {
    errors.push(`${ref} field "rate_limit": {max_rps, honor_retry_after} is required`);
  } else {
    if (typeof rate.max_rps !== "number" || !Number.isFinite(rate.max_rps) || rate.max_rps <= 0) {
      errors.push(
        `${ref} field "rate_limit.max_rps": ${JSON.stringify(rate.max_rps)} must be a positive finite number`,
      );
    }
    if (typeof rate.honor_retry_after !== "boolean") {
      errors.push(
        `${ref} field "rate_limit.honor_retry_after": ${JSON.stringify(rate.honor_retry_after)} must be a boolean`,
      );
    }
  }

  // review_status
  if (!isText(entry.review_status) || !REVIEW_STATUSES.includes(entry.review_status)) {
    errors.push(
      `${ref} field "review_status": ${JSON.stringify(entry.review_status)} is not one of ${REVIEW_STATUSES.join(", ")}`,
    );
  }

  // discovery provenance (VAL-MAN-022) + the lane-breaker (VAL-MAN-026)
  const discovery = isObject(entry.discovery) ? entry.discovery : null;
  if (!discovery) {
    errors.push(`${ref} field "discovery": {kind, evidence_url} is required on every entry`);
  } else {
    if (!isText(discovery.kind) || !DISCOVERY_KINDS.includes(discovery.kind)) {
      errors.push(
        `${ref} field "discovery.kind": ${JSON.stringify(discovery.kind)} is not one of ${DISCOVERY_KINDS.join(", ")}`,
      );
    }
    if (!isText(discovery.evidence_url)) {
      errors.push(
        `${ref} field "discovery.evidence_url": hiring evidence is required (domain-only discovery is rejected)`,
      );
    } else if (!/^https?:\/\//i.test(discovery.evidence_url)) {
      errors.push(
        `${ref} field "discovery.evidence_url": ${JSON.stringify(discovery.evidence_url)} is not an absolute URL`,
      );
    } else if (isBareDomainRoot(discovery.evidence_url)) {
      errors.push(
        `${ref} field "discovery.evidence_url": ${JSON.stringify(discovery.evidence_url)} is a bare domain root with no hiring signal`,
      );
    }
  }

  // fetch bookkeeping
  if (entry.last_fetched_at !== null && entry.last_fetched_at !== undefined && !isIsoDate(entry.last_fetched_at)) {
    errors.push(`${ref} field "last_fetched_at": ${JSON.stringify(entry.last_fetched_at)} is not null or a timestamp`);
  }
  if (
    entry.last_status !== null &&
    entry.last_status !== undefined &&
    !BOARD_RUN_STATUSES.includes(entry.last_status)
  ) {
    errors.push(
      `${ref} field "last_status": ${JSON.stringify(entry.last_status)} is not null or one of ${BOARD_RUN_STATUSES.join(", ")}`,
    );
  }

  // review-status-specific rules
  if (entry.review_status === "pending") {
    if (providerSet || boardSet) {
      errors.push(
        `${ref} field "provider": a pending entry carries no committed resolution ` +
          `(provider=${JSON.stringify(entry.provider)}, board_id=${JSON.stringify(entry.board_id)}) — resolve it or leave it pending`,
      );
    }
  }
  if (entry.review_status === "approved" || entry.review_status === "retired") {
    const gaps = permissionGaps(entry.permission);
    for (const gap of gaps) {
      errors.push(
        `${ref} field "${gap}": ${entry.review_status} entries require a complete non-null permission receipt`,
      );
    }
  }
  if (entry.review_status === "retired") {
    if (!isText(entry.board_id)) {
      errors.push(`${ref} field "board_id": a retired entry must keep the board id its receipt is filed under`);
    } else {
      const receiptsDir = options.receiptsDir ?? DEFAULT_RECEIPTS;
      const file = findRetirementReceipt(entry.board_id, receiptsDir);
      if (!file) {
        errors.push(
          `${ref} field "review_status": retired without a written receipt ` +
            `(expected ${join(receiptsDir, `retire-${entry.board_id}-<YYYYMMDD>.md`)})`,
        );
      } else {
        const text = readFileSync(join(receiptsDir, file), "utf8");
        const gaps = retirementReceiptGaps(text, entry);
        if (gaps.length) {
          errors.push(
            `${ref} field "review_status": the retirement receipt ${file} is incomplete (${gaps.join(", ")})`,
          );
        }
      }
    }
  }

  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// manifest validation
// ---------------------------------------------------------------------------

export function validateManifest(entries, options = {}) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(entries)) {
    return {
      errors: ["manifest: the file must be a JSON array of manifest entries"],
      warnings,
      counts: { entries: 0, approved: 0, pending: 0, retired: 0 },
    };
  }
  const counts = { entries: entries.length, approved: 0, pending: 0, retired: 0 };
  const approvedByDomain = new Map();
  const approvedByBoard = new Map();
  const approvedByEmployer = new Map();
  entries.forEach((entry, index) => {
    const result = validateEntry(entry, index, options);
    errors.push(...result.errors);
    warnings.push(...result.warnings);
    if (isObject(entry)) {
      if (REVIEW_STATUSES.includes(entry.review_status)) counts[entry.review_status] += 1;
      if (entry.review_status === "approved") {
        const ref = entryRef(entry, index);
        const domain = isText(entry.domain) ? entry.domain.trim().toLowerCase() : "";
        const board = isText(entry.board_id) ? `${entry.provider}:${entry.board_id.toLowerCase()}` : "";
        const employer = isText(entry.employer) ? entry.employer.trim().toLowerCase() : "";
        if (domain && approvedByDomain.has(domain)) {
          errors.push(`${ref} field "domain": duplicate approved domain ${JSON.stringify(entry.domain)} (also ${approvedByDomain.get(domain)})`);
        } else if (domain) {
          approvedByDomain.set(domain, ref);
        }
        if (board && approvedByBoard.has(board)) {
          errors.push(`${ref} field "board_id": duplicate approved board ${board} (also ${approvedByBoard.get(board)})`);
        } else if (board) {
          approvedByBoard.set(board, ref);
        }
        if (employer && approvedByEmployer.has(employer)) {
          warnings.push(`${ref} field "employer": duplicate approved employer name (also ${approvedByEmployer.get(employer)})`);
        } else if (employer) {
          approvedByEmployer.set(employer, ref);
        }
      }
    }
  });
  return { errors, warnings, counts };
}

/**
 * Legal review-status transitions (VAL-MAN-027/028/043):
 *   * no entry of the previous manifest may be silently absent from the next;
 *   * `pending → approved` requires a complete non-null permission receipt;
 *   * any `→ retired` requires the written receipt file on disk;
 *   * `retired → approved` is a re-review and needs a complete receipt too;
 *   * `approved → pending` is legal but warned about (ingestion stops silently).
 */
export function validateTransition(previous, next, options = {}) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(previous) || !Array.isArray(next)) {
    return { errors: ["transition: both manifests must be JSON arrays"], warnings };
  }
  const identityOf = (entry) => {
    if (!isObject(entry)) return "";
    if (isText(entry.board_id)) return `board:${(entry.provider ?? "").toLowerCase()}:${entry.board_id.toLowerCase()}`;
    if (isText(entry.domain)) return `domain:${entry.domain.trim().toLowerCase()}`;
    return isText(entry.employer) ? `employer:${entry.employer.trim().toLowerCase()}` : "";
  };
  // Every key an entry answers to. A pending → approved transition legitimately
  // CHANGES the primary identity (the entry gains its committed board, and a
  // reviewer may correct the employer spelling), so the previous row is looked
  // up under all of its keys, not just its primary one.
  const keysOf = (entry) => {
    if (!isObject(entry)) return [];
    const keys = [];
    const primary = identityOf(entry);
    if (primary) keys.push(primary);
    if (isText(entry.domain)) keys.push(`domain:${entry.domain.trim().toLowerCase()}`);
    const name = nameKey(entry.employer);
    if (name) keys.push(`name:${name}`);
    return keys;
  };
  const nextByKey = new Map();
  const nextNames = [];
  next.forEach((entry, index) => {
    for (const key of keysOf(entry)) {
      if (!nextByKey.has(key)) nextByKey.set(key, { entry, index });
    }
    const name = nameKey(entry.employer);
    if (name) nextNames.push({ name, entry, index });
  });
  previous.forEach((entry, index) => {
    const keys = keysOf(entry);
    const ref = entryRef(entry, index);
    let match = keys.map((key) => nextByKey.get(key)).find(Boolean);
    let fuzzy = false;
    if (!match) {
      // A reviewer's correction of the employer name (or the dedupe's own
      // spelling) is not a disappearance — matched, and said out loud.
      const name = nameKey(entry.employer);
      if (name.length >= 4) {
        const candidate = nextNames.find((row) => row.name.includes(name) || name.includes(row.name));
        if (candidate) {
          match = { entry: candidate.entry, index: candidate.index };
          fuzzy = true;
        }
      }
    }
    if (!match) {
      errors.push(
        `${ref} field "review_status": the entry disappeared from the manifest (${identityOf(entry) || "unidentifiable"}) — ` +
          `retired entries stay listed, never silently absent`,
      );
      return;
    }
    if (fuzzy) {
      warnings.push(
        `${ref} field "employer": matched to ${entryRef(match.entry, match.index)} by employer name ` +
          `(${JSON.stringify(entry.employer)} → ${JSON.stringify(match.entry.employer)}) — the identity changed between manifests`,
      );
    }
    const from = entry.review_status;
    const to = match.entry.review_status;
    if (from === to) return;
    const nextRef = entryRef(match.entry, match.index);
    if (to === "approved" && (from === "pending" || from === "retired")) {
      const gaps = permissionGaps(match.entry.permission);
      for (const gap of gaps) {
        errors.push(
          `${nextRef} field "${gap}": ${from} → approved refused — approval requires a complete non-null permission receipt`,
        );
      }
      if (!isText(match.entry.board_id) || !isText(match.entry.provider)) {
        errors.push(
          `${nextRef} field "board_id": ${from} → approved refused — an approved entry commits its provider and board_id`,
        );
      }
    }
    if (to === "retired") {
      const receiptsDir = options.receiptsDir ?? DEFAULT_RECEIPTS;
      const file = isText(match.entry.board_id) ? findRetirementReceipt(match.entry.board_id, receiptsDir) : null;
      if (!file) {
        errors.push(
          `${nextRef} field "review_status": ${from} → retired refused — write ` +
            `${join(receiptsDir, `retire-${match.entry.board_id ?? "<board_id>"}-<YYYYMMDD>.md`)} first`,
        );
      } else {
        const gaps = retirementReceiptGaps(readFileSync(join(receiptsDir, file), "utf8"), match.entry);
        if (gaps.length) {
          errors.push(`${nextRef} field "review_status": the retirement receipt ${file} is incomplete (${gaps.join(", ")})`);
        }
      }
    }
    if (from === "approved" && to === "pending") {
      warnings.push(
        `${nextRef} field "review_status": approved → pending stops ingestion without a retirement receipt`,
      );
    }
  });
  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    manifest: DEFAULT_MANIFEST,
    receiptsDir: DEFAULT_RECEIPTS,
    transition: null,
    json: false,
    quiet: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
      index += 1;
      return next;
    };
    if (flag === "--") continue;
    else if (flag === "--manifest") options.manifest = value();
    else if (flag === "--receipts") options.receiptsDir = value();
    else if (flag === "--transition") options.transition = value();
    else if (flag === "--json") options.json = true;
    else if (flag === "--quiet") options.quiet = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

const USAGE = `manifest:validate — validate manifest/boards.json (M2, decisions #29-#38)

  --manifest <path>     Manifest to validate (default ${DEFAULT_MANIFEST}).
  --receipts <dir>      Retirement-receipt directory (default ${DEFAULT_RECEIPTS}).
  --transition <path>   Also require a LEGAL transition from this previous manifest.
  --json                Print the verdict as JSON.
  --quiet               Print errors only.
  --help                Print this usage.

Reads only; exit 0 when every rule holds, 1 when any entry is rejected.`;

export function main(argv, io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr(`${String(error && error.message ? error.message : error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout(`${USAGE}\n`);
    return 0;
  }
  if (!existsSync(options.manifest)) {
    stderr(`manifest:validate: ${options.manifest} does not exist.\n`);
    return 1;
  }
  let entries;
  try {
    entries = JSON.parse(readFileSync(options.manifest, "utf8"));
  } catch (error) {
    stderr(`manifest:validate: ${options.manifest} is not valid JSON: ${String(error && error.message ? error.message : error)}\n`);
    return 1;
  }
  const verdict = validateManifest(entries, { receiptsDir: options.receiptsDir });
  if (options.transition) {
    if (!existsSync(options.transition)) {
      stderr(`manifest:validate: transition manifest ${options.transition} does not exist.\n`);
      return 1;
    }
    const previous = JSON.parse(readFileSync(options.transition, "utf8"));
    const transition = validateTransition(previous, entries, { receiptsDir: options.receiptsDir });
    verdict.errors.push(...transition.errors);
    verdict.warnings.push(...transition.warnings);
  }
  const ok = verdict.errors.length === 0;
  if (options.json) {
    stdout(`${JSON.stringify({ ok, ...verdict }, null, 2)}\n`);
  } else {
    for (const error of verdict.errors) stderr(`REJECTED ${error}\n`);
    if (!options.quiet) {
      for (const warning of verdict.warnings) stderr(`WARNING  ${warning}\n`);
      stdout(
        `${options.manifest}: ${verdict.counts.entries} entries ` +
          `(${verdict.counts.approved} approved, ${verdict.counts.pending} pending, ${verdict.counts.retired} retired) — ` +
          `${verdict.errors.length} error(s), ${verdict.warnings.length} warning(s)\n`,
      );
    }
  }
  return ok ? 0 : 1;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}

export const manifestValidatorPath = fileURLToPath(import.meta.url);
export const manifestValidatorDir = dirname(manifestValidatorPath);
export const manifestRoot = resolve(manifestValidatorDir, "..");
