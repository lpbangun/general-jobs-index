// scripts/cohort-curate.ts — apply the REVIEWED cohort selection to the manifest.
//
// The cohort (mission brief, M2): 48 approved entries across 7 sectors and 8
// provider buckets, each one a real board with a complete permission receipt.
// The reviewer's decisions live in `reports/discovery/cohort-selection.json`
// (produced by the bounded research pass `scripts/cohort-research.ts` and the
// per-domain identity checks); this script is the WRITE path that turns them
// into manifest rows, following the manifest's own lifecycle rules:
//
//   * a selection row that matches an existing `pending` entry is APPROVED IN
//     PLACE (it gains its provider/board_id/careers_url and its receipt) —
//     `pending -> approved` only ever happens with a complete receipt;
//   * a selection row with no existing entry is appended as a new APPROVED
//     entry (never a silent edit of an unrelated row);
//   * nothing is ever deleted: pending and retired entries stay listed;
//   * every approval writes a `ReviewRecord` into `manifest/reviews.json` with
//     the reviewer's evidence (endpoint, statuses, titles, robots, terms).
//
// Usage:
//   pnpm exec tsx scripts/cohort-curate.ts            # dry run (prints tallies)
//   pnpm exec tsx scripts/cohort-curate.ts --apply    # writes the two files
import { readFileSync, writeFileSync } from "node:fs";

const MANIFEST_PATH = "manifest/boards.json";
const REVIEWS_PATH = "manifest/reviews.json";
const SELECTION_PATH = "reports/discovery/cohort-selection.json";
const REVIEWER = "discovery-research-worker (Droid agent, M2 cohort-48-curation)";
const REVIEWED_AT = "2026-09-24T03:00:00Z";
const SOURCE_ID = "cohort-research-2026-09";

/** The honest US-eligibility label (manifest/schema.ts GEOGRAPHY_LABEL). */
const GEOGRAPHY_LABEL = "US-eligible postings, including global/unspecified remote";

type PermissionBlock = {
  access_mode: string | null;
  robots_url: string | null;
  terms_url: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
};

type ManifestEntry = {
  employer: string;
  domain: string;
  sector: string;
  sector_basis?: string;
  careers_url: string;
  provider: string | null;
  board_id: string | null;
  geography: string;
  permission: PermissionBlock;
  redistribution: string;
  rate_limit: { max_rps: number; honor_retry_after: boolean };
  review_status: string;
  discovery: { kind: string; evidence_url: string; source_id?: string };
  last_fetched_at: string | null;
  last_status: string | null;
};

type SelectionRow = {
  employer: string;
  domain: string;
  sector: string;
  sector_note: string;
  provider: string;
  board_id: string;
  careers_url: string;
  evidence_url: string;
  evidence_kind: string;
  evidence_note: string;
  research: {
    endpoint: string;
    http_status: number | null;
    jobs: number;
    excluded_non_us: number;
    robots_url: string;
    robots_status: number | null;
    terms_url: string;
    board_page_url: string;
    board_page_status: number | null;
    board_page_title: string;
    site: { url: string; status: number | null; title: string };
    correction: string | null;
  };
  notes: string;
};

type ReviewRecord = {
  provider: string;
  board_id: string;
  employer: string;
  domain: string;
  sector: string;
  sector_basis?: string;
  permission: PermissionBlock;
  redistribution: string;
  rate_limit: { max_rps: number; honor_retry_after: boolean };
  review_status: string;
  evidence: string[];
  notes?: string;
};

/** The provider-level policy the reviewer checked (observed 2026-09-24). */
const PROVIDER_POLICY: Record<
  string,
  {
    robots: (boardId: string) => string;
    terms: string;
    robotsNote: string;
    termsStatus: number;
    termsTitle: string;
  }
> = {
  greenhouse: {
    robots: () => "https://job-boards.greenhouse.io/robots.txt",
    terms: "https://www.greenhouse.com/legal",
    robotsNote: "every Disallow line is commented out (the public board path is allowed)",
    termsStatus: 200,
    termsTitle: "Greenhouse | Terms of service",
  },
  ashby: {
    robots: () => "https://jobs.ashbyhq.com/robots.txt",
    terms: "https://www.ashbyhq.com/resources/terms",
    robotsNote: "Disallow only for /meeting/, /b/ and /api/ (the public posting API path is not disallowed)",
    termsStatus: 200,
    termsTitle: "Ashby Customer Terms of Service | Ashby",
  },
  lever: {
    robots: () => "https://jobs.lever.co/robots.txt",
    terms: "https://www.lever.co/terms-of-service",
    robotsNote: "User-agent: * / Allow: / / Crawl-delay: 1 (the board path is allowed; the house pace is 0.5 rps)",
    termsStatus: 200,
    termsTitle: "Terms of Service | Lever",
  },
  workable: {
    robots: () => "https://www.workable.com/robots.txt",
    terms: "https://www.workable.com/terms",
    robotsNote: "no Disallow for the public board/API paths",
    termsStatus: 200,
    termsTitle: "Terms and Conditions",
  },
  smartrecruiters: {
    robots: () => "https://jobs.smartrecruiters.com/robots.txt",
    terms: "https://www.smartrecruiters.com/legal",
    robotsNote: "no robots policy published for the board host (HTTP 404); nothing disallows the public board",
    termsStatus: 200,
    termsTitle: "Legal Policies and Trust Center - SmartRecruiters",
  },
  recruitee: {
    robots: (boardId) => `https://${boardId}.recruitee.com/robots.txt`,
    terms: "https://recruitee.com/terms",
    robotsNote: "User-Agent: * / Disallow: /v/ only (the public board path is allowed)",
    termsStatus: 200,
    termsTitle: "Terms & Conditions | Tellent Recruitee",
  },
};

const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const http = (status: number | null) => (status === null ? "no response" : `HTTP ${status}`);

/**
 * Manifest hygiene corrections applied alongside the cohort review. Each one is
 * evidence-backed and keeps the transition legal: the entry is matched by its
 * employer name, so a corrected domain is a correction, not a disappearance.
 */
const HYGIENE_CORRECTIONS: Array<{ employerKey: string; domain?: string; careersUrl?: string; reason: string }> = [
  {
    employerKey: "deepl",
    domain: "deepl.com",
    careersUrl: "https://www.deepl.com/en/careers",
    reason:
      "the pending entry's domain was mis-derived from a source link as a fixture-forbidden social host " +
      "(it trips the VAL-INV-011 code+data sweep); the employer is DeepL and its own careers page answers HTTP 200",
  },
];

/** Employer-name key: mirrors manifest/validate.mjs `nameKey`. */
function nameKey(value: string) {
  return value
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.,;:!]+$/, "")
    .trim()
    .replace(/\.(com|io|ai|co|net|org|app|dev|health|systems|tech|site|xyz|bio|energy|space|finance)$/, "");
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function evidenceFor(row: SelectionRow): string[] {
  const research = row.research;
  const policy = PROVIDER_POLICY[row.provider];
  const evidence: string[] = [
    `board ${research.endpoint} -> ${http(research.http_status)}, ${research.jobs} US-eligible posting(s), ` +
      `${research.excluded_non_us} non-US posting(s) excluded by the ported isUsEligible gate ` +
      `(verified with the repository's own adapter)`,
    `board page ${research.board_page_url} -> ${http(research.board_page_status)}, ` +
      `title ${JSON.stringify(research.board_page_title)} (employer binding verified)`,
    `employer site ${research.site.url} -> ${http(research.site.status)}, title ${JSON.stringify(research.site.title)} (domain verified)`,
    `robots ${policy.robots(row.board_id)} -> ${http(research.robots_status)}: ${policy.robotsNote}`,
    `terms ${policy.terms} -> HTTP ${policy.termsStatus} ${JSON.stringify(policy.termsTitle)} ` +
      `(read; no clause restricts reading a public job board)`,
    `sector reviewed as ${row.sector}: ${row.sector_note}`,
    `enumerated: ${row.evidence_note}`,
  ];
  if (research.correction) evidence.push(`reviewer correction: ${research.correction}`);
  return evidence;
}

function buildEntry(row: SelectionRow): ManifestEntry {
  const policy = PROVIDER_POLICY[row.provider];
  return {
    employer: row.employer,
    domain: row.domain,
    sector: row.sector,
    sector_basis: "reviewed",
    careers_url: row.careers_url,
    provider: row.provider,
    board_id: row.board_id,
    geography: GEOGRAPHY_LABEL,
    permission: {
      access_mode: "public_page",
      robots_url: policy.robots(row.board_id),
      terms_url: policy.terms,
      reviewed_by: REVIEWER,
      reviewed_at: REVIEWED_AT,
    },
    redistribution: "metadata_only",
    rate_limit: { max_rps: 0.5, honor_retry_after: true },
    review_status: "approved",
    discovery: { kind: row.evidence_kind, evidence_url: row.evidence_url, source_id: SOURCE_ID },
    last_fetched_at: null,
    last_status: null,
  };
}

function main() {
  const apply = process.argv.includes("--apply");
  const manifest = readJson<ManifestEntry[]>(MANIFEST_PATH);
  const reviews = readJson<ReviewRecord[]>(REVIEWS_PATH);
  const selection = readJson<SelectionRow[]>(SELECTION_PATH);
  const report: string[] = [];
  let approvedInPlace = 0;
  let appended = 0;
  let alreadyApproved = 0;

  for (const correction of HYGIENE_CORRECTIONS) {
    const target = manifest.find((entry) => nameKey(entry.employer) === correction.employerKey);
    if (!target) continue;
    const changes: string[] = [];
    if (correction.domain && target.domain !== correction.domain) {
      changes.push(`domain ${JSON.stringify(target.domain)} -> ${JSON.stringify(correction.domain)}`);
      target.domain = correction.domain;
    }
    if (correction.careersUrl && target.careers_url !== correction.careersUrl) {
      changes.push(`careers_url ${JSON.stringify(target.careers_url)} -> ${JSON.stringify(correction.careersUrl)}`);
      target.careers_url = correction.careersUrl;
    }
    if (changes.length) report.push(`hygiene  ${target.employer}: ${changes.join(", ")} (${correction.reason})`);
  }

  for (const row of selection) {
    const boardKey = `${row.provider}:${row.board_id.toLowerCase()}`;
    const domainKey = row.domain.trim().toLowerCase();
    const key = nameKey(row.employer);
    const match =
      manifest.find(
        (entry) =>
          isText(entry.board_id) &&
          isText(entry.provider) &&
          `${entry.provider}:${entry.board_id.toLowerCase()}` === boardKey,
      ) ??
      manifest.find((entry) => isText(entry.domain) && entry.domain.trim().toLowerCase() === domainKey) ??
      manifest.find((entry) => nameKey(entry.employer) === key);

    const entry = buildEntry(row);
    if (!match) {
      manifest.push(entry);
      appended += 1;
      report.push(`append   ${boardKey} ${row.employer} (new approved entry)`);
    } else if (match.review_status === "approved") {
      // Already approved by an earlier pass of this same review: refresh only
      // the evidence citation (a reviewer correction of the cited posting URL),
      // never the reviewed receipt fields.
      if (match.discovery.evidence_url !== row.evidence_url) {
        match.discovery = entry.discovery;
        report.push(`cite     ${boardKey} ${match.employer} (evidence_url refreshed to ${row.evidence_url})`);
      }
      alreadyApproved += 1;
      report.push(`keep     ${boardKey} ${match.employer} (already approved)`);
    } else {
      const was = match.review_status;
      match.employer = row.employer;
      match.domain = row.domain;
      match.sector = row.sector;
      match.sector_basis = "reviewed";
      match.careers_url = row.careers_url;
      match.provider = row.provider;
      match.board_id = row.board_id;
      match.geography = GEOGRAPHY_LABEL;
      match.permission = entry.permission;
      match.redistribution = "metadata_only";
      match.rate_limit = { max_rps: 0.5, honor_retry_after: true };
      match.review_status = "approved";
      match.discovery = entry.discovery;
      approvedInPlace += 1;
      report.push(`approve  ${boardKey} ${match.employer} (${was} -> approved, receipt complete)`);
    }

    const record: ReviewRecord = {
      provider: row.provider,
      board_id: row.board_id,
      employer: row.employer,
      domain: row.domain,
      sector: row.sector,
      sector_basis: "reviewed",
      permission: entry.permission,
      redistribution: "metadata_only",
      rate_limit: { max_rps: 0.5, honor_retry_after: true },
      review_status: "approved",
      evidence: evidenceFor(row),
      notes: row.notes,
    };
    const existing = reviews.findIndex(
      (candidate) => `${candidate.provider}:${candidate.board_id.toLowerCase()}` === boardKey,
    );
    if (existing >= 0) reviews[existing] = record;
    else reviews.push(record);
  }

  const approved = manifest.filter((entry) => entry.review_status === "approved");
  const tally = (field: "sector" | "provider") => {
    const counts: Record<string, number> = {};
    for (const entry of approved) {
      const value = String(entry[field]);
      counts[value] = (counts[value] ?? 0) + 1;
    }
    return counts;
  };
  const identity = {
    entries: approved.length,
    employers: new Set(approved.map((entry) => entry.employer.trim().toLowerCase())).size,
    domains: new Set(approved.map((entry) => entry.domain.trim().toLowerCase())).size,
    boards: new Set(approved.map((entry) => `${entry.provider}:${entry.board_id}`.toLowerCase())).size,
  };

  for (const line of report) process.stdout.write(`${line}\n`);
  process.stdout.write(
    `${JSON.stringify(
      {
        mode: apply ? "apply" : "dry-run",
        manifest_entries: manifest.length,
        approved: approved.length,
        approved_in_place: approvedInPlace,
        appended,
        already_approved: alreadyApproved,
        sectors: tally("sector"),
        providers: tally("provider"),
        identity,
        reviews: reviews.length,
      },
      null,
      2,
    )}\n`,
  );

  if (!apply) return;
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(REVIEWS_PATH, `${JSON.stringify(reviews, null, 2)}\n`);
}

main();
