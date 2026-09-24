// Board resolution (M2, VAL-MAN-013/014/015/016): one deduped employer lead in,
// one canonical board out — or an honest "not resolved".
//
// THE RULES (binding, from the contract):
//   * resolution runs over the LEAD'S OWN LINKS, never over a guessed slug and
//     never over a probe of "likely" board names (the ported auto-probing was
//     deliberately left behind in oh-shi);
//   * the ported `detectAtsCandidatesFromLinks` supplies the candidates for the
//     seven ATS families. Exactly ONE distinct candidate resolves. Two or more
//     DISTINCT candidates (two families, or two board ids of one family) are
//     AMBIGUOUS: the entry stays unresolved and `pending` — never guessed;
//     the same candidate repeated across links is still one candidate;
//   * zero ATS candidates does NOT mean "structured": a first-party career page
//     only resolves as `structured` when the page itself was VERIFIED to carry
//     JobPosting JSON-LD (or the ported semantic posting shape). That
//     verification is a real fetch (`probeStructuredSource`) whose result is
//     passed in here as evidence, so the pure resolver stays offline-testable;
//   * a non-family hosted board (BambooHR, Teamtailor, Workday, …) yields NO
//     candidate at all: those entries stay `pending` with no committed
//     provider, which is the honest state, not a defect.
//
// Structured board identity: the ported convention stores a structured source's
// URL as its `boardId`. A manifest `board_id` must pass the global sanitizer
// (no URL), so a structured entry's `board_id` is the employer's normalized
// apex domain and `careers_url` is the verified page — the ingest seam maps
// board_id → careers_url when it crawls (see `src/ingest/run.ts`).
import { detectAtsCandidatesFromLinks } from "../lib/ats-adapters";
import { parseStructuredCareerPage } from "../lib/structured-career-page";
import { boardIdIsValid, MANIFEST_PROVIDERS, type ManifestProvider } from "../../manifest/schema";
import { employerDomain } from "./leads";

/** One candidate board, with the link that produced it (resolution evidence). */
export type BoardCandidate = {
  provider: ManifestProvider;
  board_id: string;
  careers_url: string;
  /** The lead link this candidate was read from. */
  evidence_url: string;
};

/** A VERIFIED first-party structured page (JSON-LD / semantic posting). */
export type StructuredQualification = {
  careers_url: string;
  board_id: string;
  evidence: "jsonld_jobposting" | "semantic_posting";
  /** How many postings the page yielded when it was verified (≥1). */
  postings: number;
};

export type BoardResolution =
  | {
      resolved: true;
      provider: ManifestProvider;
      board_id: string;
      careers_url: string;
      candidates: BoardCandidate[];
      structured: StructuredQualification | null;
    }
  | {
      resolved: false;
      /** `no_candidate` = nothing to resolve; `ambiguous` = candidates disagree. */
      reason: "no_candidate" | "ambiguous";
      candidates: BoardCandidate[];
      structured: StructuredQualification | null;
    };

/** ATS-family candidates for a lead's links, deduped and deterministically ordered. */
export function detectBoardCandidates(links: readonly string[]): BoardCandidate[] {
  const detected = detectAtsCandidatesFromLinks([...links]);
  return detected.map((candidate) => {
    const source = [...links].find((link) => {
      try {
        return linkEvidence(link, candidate.provider, candidate.boardId);
      } catch {
        return false;
      }
    });
    return {
      provider: candidate.provider as ManifestProvider,
      board_id: candidate.boardId,
      careers_url: candidate.careersUrl,
      evidence_url: source ?? candidate.careersUrl,
    };
  });
}

/** True when `link` is the link the ported detection read this candidate from. */
function linkEvidence(link: string, provider: string, boardId: string): boolean {
  const detected = detectAtsCandidatesFromLinks([link]);
  return detected.some(
    (candidate) =>
      candidate.provider === provider &&
      candidate.boardId.toLowerCase() === boardId.toLowerCase(),
  );
}

export type ResolveBoardOptions = {
  /** VERIFIED structured evidence for this lead (from `probeStructuredSource`). */
  structured?: StructuredQualification | null;
};

/**
 * Resolve ONE lead's canonical board. Pure: structured qualification must have
 * been verified beforehand and is passed in as evidence.
 */
export function resolveBoardFromLinks(
  links: readonly string[],
  options: ResolveBoardOptions = {},
): BoardResolution {
  const candidates = detectBoardCandidates(links);
  const structured = options.structured ?? null;
  if (candidates.length === 1) {
    const [only] = candidates;
    return {
      resolved: true,
      provider: only.provider,
      board_id: only.board_id,
      careers_url: only.careers_url,
      candidates,
      structured,
    };
  }
  if (candidates.length > 1) {
    return { resolved: false, reason: "ambiguous", candidates, structured };
  }
  if (structured && boardIdIsValid(structured.board_id)) {
    return {
      resolved: true,
      provider: "structured",
      board_id: structured.board_id,
      careers_url: structured.careers_url,
      candidates,
      structured,
    };
  }
  return { resolved: false, reason: "no_candidate", candidates, structured };
}

/** Providers a lead link may resolve to (the 8 manifest buckets). */
export function isManifestProviderValue(value: unknown): value is ManifestProvider {
  return typeof value === "string" && (MANIFEST_PROVIDERS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Structured-page verification (the ONE real fetch this module performs)
// ---------------------------------------------------------------------------

/** Extract `application/ld+json` blocks from a page (JobPosting detection). */
function jsonLdBlocks(html: string): string[] {
  const blocks: string[] = [];
  const pattern = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) blocks.push(match[1]);
  return blocks;
}

/** True when the page publishes at least one schema.org JobPosting node. */
export function hasJobPostingJsonLd(html: string): boolean {
  for (const block of jsonLdBlocks(html)) {
    try {
      const parsed = JSON.parse(block.trim()) as unknown;
      if (containsJobPosting(parsed)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function containsJobPosting(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsJobPosting);
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const type = record["@type"];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((entry) => typeof entry === "string" && entry.toLowerCase() === "jobposting")) {
    return true;
  }
  if (containsJobPosting(record["@graph"])) return true;
  return Object.values(record).some((nested) => containsJobPosting(nested));
}

export type StructuredProbeResult =
  | ({ qualified: true } & StructuredQualification)
  | { qualified: false; reason: "http_error" | "not_structured" | "no_domain"; status?: number };

/**
 * VERIFY a first-party career page as a structured source: fetch it once, then
 * require either JobPosting JSON-LD or the ported semantic-posting shape with
 * ≥1 posting. No crawling happens here — one page, one honest answer.
 */
export async function probeStructuredSource(
  url: string,
  options: { fetcher?: typeof fetch; domain?: string } = {},
): Promise<StructuredProbeResult> {
  // The guarded derivation: a fixture-jail / social/media host is never a
  // structured board identity, and the probe answers before any request.
  const domain = employerDomain(options.domain ?? url);
  if (!domain) return { qualified: false, reason: "no_domain" };
  const fetcher = options.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: {
        "user-agent": "GENERAL-JOBS-INDEX/1.0 structured-source-verifier (contact: repo maintainer)",
        accept: "text/html",
      },
    });
  } catch {
    return { qualified: false, reason: "http_error" };
  }
  if (!response.ok) return { qualified: false, reason: "http_error", status: response.status };
  const html = await response.text();
  const jsonld = hasJobPostingJsonLd(html);
  let postings = 0;
  try {
    postings = parseStructuredCareerPage(html, url).length;
  } catch {
    postings = 0;
  }
  if (jsonld && postings >= 1) {
    return {
      qualified: true,
      careers_url: url,
      board_id: domain,
      evidence: "jsonld_jobposting",
      postings,
    };
  }
  if (postings >= 1) {
    return {
      qualified: true,
      careers_url: url,
      board_id: domain,
      evidence: "semantic_posting",
      postings,
    };
  }
  return { qualified: false, reason: "not_structured" };
}

/**
 * The honest robots pre-check for the bounded verification pass: a `robots.txt`
 * that disallows the whole site for everyone stops the pass on that host. Full
 * path matching is deliberately out of scope here (the milestone's verification
 * requests are single-page and rate-limited); "disallow everything" is the one
 * verdict that must never be ignored.
 */
export function robotsDisallowsAll(robotsTxt: string): boolean {
  let applies = false;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (field === "user-agent") {
      applies = value === "*";
      continue;
    }
    if (applies && field === "disallow" && (value === "/" || value === "/*")) return true;
  }
  return false;
}
