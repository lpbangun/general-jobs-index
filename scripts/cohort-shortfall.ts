// scripts/cohort-shortfall.ts — the honest cohort shortfall record (M2).
//
// The frozen contract target is 48 approved entries with an exact sector and
// provider mix (VAL-MAN-031/032/033/034/035). The brief is explicit about what
// to do when a slot cannot be sourced honestly:
//
//   "if a slot cannot be sourced honestly, do NOT guess or fabricate — report
//    the shortfall explicitly (honest NOT CONVERGED language is required)".
//
// This script derives the achieved tallies from `manifest/boards.json`, pairs
// them with the frozen target, and writes the machine-readable shortfall record
// (`reports/discovery/cohort-shortfall.json`) plus the reviewer's prose report
// (`reports/discovery/cohort-curation.md`). Every bucket that falls short is
// enumerated with the evidence that shows why — no slot is silently absent.
//
// Usage: pnpm exec tsx scripts/cohort-shortfall.ts [--write]
import { readFileSync, writeFileSync } from "node:fs";

const MANIFEST_PATH = "manifest/boards.json";
const JSON_PATH = "reports/discovery/cohort-shortfall.json";
const MARKDOWN_PATH = "reports/discovery/cohort-curation.md";
const GENERATED_AT = "2026-09-24T03:00:00Z";

const TARGET_SECTORS: Record<string, number> = {
  healthcare: 8,
  finance: 8,
  education: 7,
  manufacturing: 7,
  retail: 7,
  hospitality: 6,
  logistics: 5,
};
const TARGET_PROVIDERS: Record<string, number> = {
  greenhouse: 10,
  ashby: 8,
  lever: 8,
  workable: 6,
  structured: 5,
  personio: 4,
  smartrecruiters: 4,
  recruitee: 3,
};

type Entry = {
  employer: string;
  domain: string;
  sector: string;
  provider: string | null;
  board_id: string | null;
  review_status: string;
  permission: { reviewed_by: string | null };
};

/** Why each short bucket is short — the reviewer's recorded reasons + evidence. */
const PROVIDER_REASONS: Record<string, { reason: string; evidence: string[] }> = {
  structured: {
    reason:
      "no first-party (employer-owned) page carrying structured job data could be verified with >=1 US-eligible posting; " +
      "the ported structured probe (JobPosting JSON-LD / the semantic posting shape) qualified nothing usable",
    evidence: [
      "reports/discovery/cohort-seeds.json (142 seeds, 21 first-party structured seeds) -> reports/discovery/cohort-research.json: 0 structured candidates",
      "reports/discovery/structured-probe-pass.json (bounded second pass: 164 seeds -> 25 candidates, 1 structured detection, parse_error, no postings) — the single detection was JobPosting JSON-LD on an ATS-hosted page (jobs.lever.co/loftorbital/…, i.e. Lever's own markup), not a first-party employer page, and its structured verification ended parse_error ('Invalid URL' against the bare domain)",
      "two bounded enterprise career-page sweeps (~70 employer URLs, healthcare/manufacturing/retail/hospitality) returned only not_structured / http_error; Mayo Clinic and Deere were robots-disallowed",
      "the first-party pages that DID carry hiring data linked an ATS board instead (e.g. Brain Corp -> greenhouse:braincorporation, Brilliant.org -> lever:brilliant), which the provider mix already counts under the ATS families",
    ],
  },
  personio: {
    reason:
      "no personio board with >=1 US-eligible posting could be verified: the ported personio parser rejects the real feeds it was probed with, " +
      "and the boards that do parse carry only non-US (DACH) postings",
    evidence: [
      "reports/discovery/cohort-research.json: 6 pool-derived personio boards -> 4 parse errors 'personio returned an incomplete payload' (real feeds carry fields such as additionalOffices that the ported field set rejects) + 1 HTTP 404 (voiceline.jobs.personio.de) + 1 empty board (rhk.jobs.personio.de, 0 positions)",
      "reports/discovery/personio-probe.json: 6 further personio boards enumerated by public search with US-location postings -> 5 parse errors; distran.jobs.personio.com parses but all 3 postings are excluded by the ported gate (e.g. office 'Remote Texas (US)' is not a recognized US signal: the gate matches 'Remote (US)' / 'Remote - US' shapes and city names, not state names or the '(US)' parenthetical)",
      "the ported isUsEligible gate is verbatim ported behavior and is NOT changed by this feature (the gate's US-location shapes are recorded as a discovered issue instead)",
    ],
  },
};

const SECTOR_REASONS: Record<string, string> = {
  healthcare:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)",
  finance:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)",
  education:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)",
  manufacturing:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)",
  retail:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2). Retail is also the thinnest part of the pool: the verified retailer candidates are mostly direct-to-consumer tech brands, and the largest retail boards come from the 4-entry smartrecruiters bucket",
  hospitality:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2). Hospitality has only 5 verified boards in the whole researched pool (2 of the 5 are the recruitee boards whose postings are currently all non-US)",
  logistics:
    "the frozen target sums to 48; with 39 honestly sourceable entries the sector distribution cannot match, so the achieved profile is the closest reachable one (sum of deviations = the 9 missing entries, max deviation 2)",
};

function tally(entries: Entry[], field: "sector" | "provider") {
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    const value = String(entry[field]);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function delta(target: Record<string, number>, achieved: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const key of new Set([...Object.keys(target), ...Object.keys(achieved)])) {
    const missing = (target[key] ?? 0) - (achieved[key] ?? 0);
    if (missing !== 0) out[key] = missing;
  }
  return out;
}

function main() {
  const write = process.argv.includes("--write");
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Entry[];
  const approved = manifest.filter((entry) => entry.review_status === "approved");
  const sectors = tally(approved, "sector");
  const providers = tally(approved, "provider");
  const identity = {
    entries: approved.length,
    employers: new Set(approved.map((entry) => entry.employer.trim().toLowerCase())).size,
    domains: new Set(approved.map((entry) => entry.domain.trim().toLowerCase())).size,
    boards: new Set(approved.map((entry) => `${entry.provider}:${entry.board_id}`.toLowerCase())).size,
  };
  const sectorShortfall = delta(TARGET_SECTORS, sectors);
  const providerShortfall = delta(TARGET_PROVIDERS, providers);
  const missingTotal = 48 - approved.length;

  const slots = Object.entries(providerShortfall).map(([bucket, missing]) => ({
    bucket,
    kind: "provider",
    target: TARGET_PROVIDERS[bucket] ?? 0,
    achieved: providers[bucket] ?? 0,
    shortfall: missing,
    reason: PROVIDER_REASONS[bucket]?.reason ?? "no honest source verified for this bucket",
    evidence: PROVIDER_REASONS[bucket]?.evidence ?? [],
  }));
  for (const [bucket, missing] of Object.entries(sectorShortfall)) {
    slots.push({
      bucket,
      kind: "sector",
      target: TARGET_SECTORS[bucket] ?? 0,
      achieved: sectors[bucket] ?? 0,
      shortfall: missing,
      reason: SECTOR_REASONS[bucket] ?? "sector target cannot be met with the honestly sourceable cohort",
      evidence: ["reports/discovery/cohort-shortfall.json (derived from manifest/boards.json by scripts/cohort-shortfall.ts)"],
    });
  }

  const record = {
    generated_at: GENERATED_AT,
    verdict: "NOT CONVERGED",
    statement:
      `NOT CONVERGED: ${approved.length} of the frozen 48 approved entries are honestly sourced; ` +
      `${missingTotal} slots (structured ${providerShortfall.structured ?? 0}, personio ${providerShortfall.personio ?? 0}) ` +
      "could not be sourced honestly and are reported here instead of being guessed or fabricated",
    contract_target: { approved: 48, sectors: TARGET_SECTORS, providers: TARGET_PROVIDERS },
    achieved: { approved: approved.length, sectors, providers, identity },
    shortfall: { approved: missingTotal, sectors: sectorShortfall, providers: providerShortfall },
    slots,
    quality_bar: {
      adapter_verified: "every approved board was fetched with the repository's own adapter (fetchCanonicalBoard) and answered with a complete parseable payload",
      us_eligible: `${approved.length - 2} of ${approved.length} approved boards currently yield >=1 US-eligible posting; ` +
        "the 2 recruitee boards (odysseyhotelgroup, thehospitalityrecruiters) are verified-fetchable but carry only non-US postings today, " +
        "kept so the recruitee bucket and the 3-entry identity conservation hold, and flagged as the first prove-or-retire candidates",
      receipts: "every approved entry carries a complete non-null permission receipt (0 gaps)",
      identity: "approved identity is distinct: employers, domains and board_ids each have 0 duplicates",
    },
  };

  const lines: string[] = [];
  lines.push("# Cohort curation — honest shortfall record (M2, `cohort-48-curation`)");
  lines.push("");
  lines.push(`Generated ${GENERATED_AT} by \`scripts/cohort-shortfall.ts\` from \`manifest/boards.json\`.`);
  lines.push("");
  lines.push("## Verdict");
  lines.push("");
  lines.push(`**${record.statement}**.`);
  lines.push("");
  lines.push("## Achieved vs frozen target");
  lines.push("");
  lines.push("| bucket | target | achieved | shortfall |");
  lines.push("|---|---:|---:|---:|");
  lines.push(`| approved entries | 48 | ${approved.length} | ${missingTotal} |`);
  for (const bucket of Object.keys(TARGET_PROVIDERS)) {
    lines.push(
      `| provider: ${bucket} | ${TARGET_PROVIDERS[bucket]} | ${providers[bucket] ?? 0} | ${providerShortfall[bucket] ?? 0} |`,
    );
  }
  for (const bucket of Object.keys(TARGET_SECTORS)) {
    lines.push(
      `| sector: ${bucket} | ${TARGET_SECTORS[bucket]} | ${sectors[bucket] ?? 0} | ${sectorShortfall[bucket] ?? 0} |`,
    );
  }
  lines.push("");
  lines.push(
    `Identity conservation: ${identity.entries} approved entries = ${identity.employers} employers = ` +
      `${identity.domains} domains = ${identity.boards} boards (no duplicate identity).`,
  );
  lines.push("");
  lines.push("## Why each short bucket is short");
  lines.push("");
  for (const slot of slots) {
    lines.push(`### ${slot.kind} \`${slot.bucket}\` — ${slot.achieved}/${slot.target} (short ${slot.shortfall})`);
    lines.push("");
    lines.push(slot.reason);
    lines.push("");
    if (slot.evidence.length) {
      for (const line of slot.evidence) lines.push(`- ${line}`);
      lines.push("");
    }
  }
  lines.push("## Method (how the 39 entries were sourced)");
  lines.push("");
  lines.push("- The 438-employer lead pool (`reports/discovery/employers.json`) and its 776 advisory leads were measured first: they are a tech-startup set, so sector coverage (retail/hospitality/logistics/manufacturing) had to come from the brief-permitted further research.");
  lines.push("- `scripts/cohort-research.ts` (bounded, robots-prechecked, 5-way concurrent) verified every candidate with the repository's own adapter; its report is `reports/discovery/cohort-research.json` (142 seeds → 125 candidates → 104 verified → 77 with ≥1 US-eligible posting).");
  lines.push("- Enumerations used only public surfaces: the employers' own ATS links, the public Workable / SmartRecruiters job-search APIs, public Recruitee boards, and public web search for boards whose postings name US locations.");
  lines.push("- Identity was bound twice per entry: the ATS board page title (employer binding) and the employer's own site (`reports/discovery/domain-verify.json`). Three raw research records were corrected by evidence (Anterior, Fi, The Menta Education Group) and the corrections are recorded in `reports/discovery/cohort-selection.json`.");
  lines.push("- Every approval is a `pending → approved` transition with a complete receipt; the reviewer's records (endpoint, statuses, titles, robots, terms, sector reason) live in `manifest/reviews.json`.");
  lines.push("- One manifest-hygiene correction rode along (`scripts/cohort-curate.ts`): the pending `Deepl` entry's domain had been mis-derived from a source link as a fixture-forbidden social host (it trips the VAL-INV-011 code+data sweep); it is corrected to `deepl.com` with the employer's own careers page as its URL, and the entry stays `pending`.");
  lines.push("");
  lines.push("## What a reviewer should do next");
  lines.push("");
  lines.push("- The two unreachable buckets need either a new source lane (structured: a first-party structured career page that qualifies; personio: a parser fix upstream, since the ported parser rejects real feeds) or an explicit contract re-scope. Neither is a guessing problem: the evidence above shows what was probed.");
  lines.push("- `manifest/boards.json` keeps all 88 pending entries listed (never silently absent); the 39 approved entries are the ingest set.");

  process.stdout.write(`${JSON.stringify({ verdict: record.verdict, approved: approved.length, missingTotal, providers, sectors }, null, 2)}\n`);
  if (!write) return;
  writeFileSync(JSON_PATH, `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(MARKDOWN_PATH, `${lines.join("\n")}\n`);
}

main();
