import type { D1Driver } from "../db/d1-driver";
import { isManifestSector, type ManifestSector } from "../../manifest/schema";
import { normalizeSector, SECTOR_TAXONOMY, type SectorName } from "../lib/types";
import { WIKIDATA_EMPLOYER_SOURCE_ID } from "./collectors";
import { canonicalJson, loadReviewedSourceReceipts, sha256 } from "./operations";

export type JobSectorEvidence = {
  source_id: typeof WIKIDATA_EMPLOYER_SOURCE_ID;
  sector: Exclude<SectorName, "Other">;
  industry_labels: string[];
  evidence_url: string;
  official_website: string;
  exact_domain_match: true;
  source_receipt_sha256: string;
};

export type EmployerManifestSectorEvidence = {
  source_id: typeof WIKIDATA_EMPLOYER_SOURCE_ID;
  sector: ManifestSector;
  industry_labels: string[];
  evidence_url: string;
  official_website: string;
  exact_domain_match: true;
  source_receipt_sha256: string;
};

type VerifiedWikidataIndustries = {
  labels: string[];
  evidenceUrl: string;
  officialWebsite: string;
  receiptHash: string;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function normalizedWebDomain(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return "";
    return url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  } catch { return ""; }
}

function wikidataEntityUrl(value: unknown): string {
  if (typeof value !== "string" || !/^https:\/\/www\.wikidata\.org\/entity\/Q[0-9]+$/.test(value)) return "";
  return value;
}

function sourceIndustryLabels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8 ||
      !value.every((item) => typeof item === "string" && item.trim().length > 0 && item.length <= 160)) return [];
  return [...new Set(value.map((item) => (item as string).trim()))].sort();
}

function jobSectorForLabels(labels: readonly string[]): Exclude<SectorName, "Other"> | null {
  const sectors = [...new Set(labels.map((label) => normalizeSector(label)))];
  if (sectors.length !== 1 || sectors[0] === "Other" || !SECTOR_TAXONOMY.includes(sectors[0])) return null;
  return sectors[0] as Exclude<SectorName, "Other">;
}

function manifestSectorForLabel(label: string): ManifestSector | null {
  if (/\b(health\w*|medical\w*|clinic\w*|hospital|biotech\w*|life sciences?|pharma\w*)\b/i.test(label)) return "healthcare";
  if (/\b(financ\w*|bank\w*|payment\w*|insur\w*|credit|lending|invest\w*|accounting|fintech)\b/i.test(label)) return "finance";
  if (/\b(education|school|university|learning|teaching|student|tutoring)\b/i.test(label)) return "education";
  if (/\b(manufactur\w*|industrial|robotics?|hardware|machinery|aerospace|automotive)\b/i.test(label)) return "manufacturing";
  if (/\b(retail|e[ -]?commerce|consumer(?: [a-z]+)? products?|marketplace|grocery|shopping)\b/i.test(label)) return "retail";
  if (/\b(hospitality|hotel|restaurant|tourism|catering|resort|travel)\b/i.test(label)) return "hospitality";
  if (/\b(logistics?|freight|shipping|supply chain|warehouse|delivery|transportation|mobility)\b/i.test(label)) return "logistics";
  return null;
}

function manifestSectorForLabels(labels: readonly string[]): ManifestSector | null {
  const sectors = [...new Set(labels.map(manifestSectorForLabel))];
  return sectors.length === 1 && isManifestSector(sectors[0]) ? sectors[0] : null;
}

async function verifiedWikidataIndustries(
  driver: D1Driver,
  leadPayload: unknown,
  employerDomain: string,
  permittedSources: readonly string[],
): Promise<VerifiedWikidataIndustries | null> {
  const support = record(record(leadPayload)?.wikidata_employer_support);
  if (!support || support.source_id !== WIKIDATA_EMPLOYER_SOURCE_ID ||
      support.exact_domain_match !== true || !permittedSources.includes(WIKIDATA_EMPLOYER_SOURCE_ID)) return null;
  const evidenceUrl = wikidataEntityUrl(support.entity_url);
  const officialWebsite = typeof support.official_website === "string" ? support.official_website : "";
  const supportDomain = typeof support.domain === "string" ? support.domain.toLowerCase() : "";
  const labels = sourceIndustryLabels(support.industry_labels);
  if (!evidenceUrl || !labels.length || normalizedWebDomain(officialWebsite) !== employerDomain.toLowerCase() ||
      (supportDomain && supportDomain !== employerDomain.toLowerCase())) return null;

  const reviewed = await loadReviewedSourceReceipts(driver, [WIKIDATA_EMPLOYER_SOURCE_ID]);
  const source = reviewed.receipts[0];
  if (reviewed.refusals.length || !source || source.kind !== "sector_directory" ||
      source.access_mode !== "public_page" || source.url !== "https://query.wikidata.org/sparql") return null;
  const [stored] = await driver.query<{ receipt_sha256: string }>(
    "SELECT receipt_sha256 FROM discovery_source_receipts WHERE source_id=?",
    [WIKIDATA_EMPLOYER_SOURCE_ID],
  );
  if (!stored?.receipt_sha256 || !/^[a-f0-9]{64}$/.test(stored.receipt_sha256)) return null;
  return { labels, evidenceUrl, officialWebsite, receiptHash: stored.receipt_sha256 };
}

/** Map an exact-domain-matched source industry to the independent job-row taxonomy. */
export async function deriveJobSectorEvidence(
  driver: D1Driver,
  leadPayload: unknown,
  employerDomain: string,
  permittedSources: readonly string[],
): Promise<JobSectorEvidence | null> {
  const data = await verifiedWikidataIndustries(driver, leadPayload, employerDomain, permittedSources);
  const sector = data && jobSectorForLabels(data.labels);
  if (!data || !sector) return null;
  return {
    source_id: WIKIDATA_EMPLOYER_SOURCE_ID,
    sector,
    industry_labels: data.labels,
    evidence_url: data.evidenceUrl,
    official_website: data.officialWebsite,
    exact_domain_match: true,
    source_receipt_sha256: data.receiptHash,
  };
}

/** Map explicit source industry metadata to the unchanged seven-value employer manifest taxonomy. */
export async function deriveEmployerManifestSectorEvidence(
  driver: D1Driver,
  leadPayload: unknown,
  employerDomain: string,
  permittedSources: readonly string[],
): Promise<EmployerManifestSectorEvidence | null> {
  const data = await verifiedWikidataIndustries(driver, leadPayload, employerDomain, permittedSources);
  const sector = data && manifestSectorForLabels(data.labels);
  if (!data || !sector) return null;
  return {
    source_id: WIKIDATA_EMPLOYER_SOURCE_ID,
    sector,
    industry_labels: data.labels,
    evidence_url: data.evidenceUrl,
    official_website: data.officialWebsite,
    exact_domain_match: true,
    source_receipt_sha256: data.receiptHash,
  };
}

async function persistedEvidenceIsCurrent(
  driver: D1Driver,
  value: unknown,
  employerDomain: string,
  policyHash: string,
): Promise<Exclude<SectorName, "Other"> | null> {
  const evidence = record(value);
  if (!evidence || evidence.source_id !== WIKIDATA_EMPLOYER_SOURCE_ID ||
      evidence.exact_domain_match !== true || evidence.source_receipt_sha256 == null ||
      !/^[a-f0-9]{64}$/.test(String(evidence.source_receipt_sha256)) ||
      normalizedWebDomain(evidence.official_website) !== employerDomain.toLowerCase() ||
      !wikidataEntityUrl(evidence.evidence_url)) return null;
  const labels = sourceIndustryLabels(evidence.industry_labels);
  const sector = labels.length ? jobSectorForLabels(labels) : null;
  if (!sector || sector !== evidence.sector) return null;

  const [control] = await driver.query<{
    admission_enabled: number; stopped: number; admission_policy_sha256: string;
  }>("SELECT admission_enabled, stopped, admission_policy_sha256 FROM discovery_control WHERE id=1");
  if (!control || Number(control.admission_enabled) !== 1 || Number(control.stopped) === 1 ||
      control.admission_policy_sha256 !== policyHash) return null;
  const [grant] = await driver.query<{ policy_json: string; revoked_at: string | null }>(
    "SELECT policy_json, revoked_at FROM discovery_policy_grants WHERE policy_sha256=?",
    [policyHash],
  );
  if (!grant || grant.revoked_at) return null;
  let policy: unknown;
  try { policy = JSON.parse(grant.policy_json); } catch { return null; }
  const policyRecord = record(policy);
  const permittedSources = policyRecord?.permitted_sources;
  if (await sha256(canonicalJson(policy)) !== policyHash || !Array.isArray(permittedSources) ||
      !permittedSources.includes(WIKIDATA_EMPLOYER_SOURCE_ID)) return null;

  const reviewed = await loadReviewedSourceReceipts(driver, [WIKIDATA_EMPLOYER_SOURCE_ID]);
  const source = reviewed.receipts[0];
  if (reviewed.refusals.length || !source || source.kind !== "sector_directory" ||
      source.access_mode !== "public_page" || source.url !== "https://query.wikidata.org/sparql") return null;
  const [stored] = await driver.query<{ receipt_sha256: string }>(
    "SELECT receipt_sha256 FROM discovery_source_receipts WHERE source_id=?",
    [WIKIDATA_EMPLOYER_SOURCE_ID],
  );
  if (!stored || stored.receipt_sha256 !== evidence.source_receipt_sha256) return null;
  return sector;
}

/** Reapply source-evidenced job sectors after every complete admitted-board refresh. */
export async function applyAdmittedJobSectors(
  driver: D1Driver,
  boards: readonly {
    provider: string;
    boardId: string;
    employerDomain: string;
    policyHash: string;
    evidence: unknown;
  }[],
  ensureActive: () => Promise<void>,
): Promise<{ boards: number; evidenced_boards: number; unknown_boards: number; rows_updated: number }> {
  let evidencedBoards = 0;
  let unknownBoards = 0;
  let rowsUpdated = 0;
  for (const board of boards) {
    const sector = await persistedEvidenceIsCurrent(
      driver, board.evidence, board.employerDomain, board.policyHash,
    ) ?? "Other";
    await ensureActive();
    const result = await driver.run(
      "UPDATE jobs SET sector=? WHERE provider=? AND board_id=?",
      [sector, board.provider, board.boardId],
    );
    if (sector === "Other") unknownBoards += 1;
    else evidencedBoards += 1;
    rowsUpdated += result.changes;
  }
  return {
    boards: boards.length,
    evidenced_boards: evidencedBoards,
    unknown_boards: unknownBoards,
    rows_updated: rowsUpdated,
  };
}
