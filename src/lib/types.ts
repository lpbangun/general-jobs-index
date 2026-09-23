// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.
import type { AtsProvider } from "./provider-types";

export const SECTOR_TAXONOMY = [
  "Healthcare",
  "Biotechnology & Life Sciences",
  "Artificial Intelligence",
  "Developer Tools",
  "Enterprise Software",
  "Science & Research",
  "Food & Commerce",
  "Financial Technology",
  "Education Technology",
  "Climate & Energy",
  "Consumer",
  "Cybersecurity",
  "Logistics & Mobility",
  "Media & Entertainment",
  "Hardware & Robotics",
  "Government & Defense",
  "Real Estate",
  "Human Resources",
  "Legal Technology",
  "Other",
] as const;

export type SectorName = (typeof SECTOR_TAXONOMY)[number];

export type SectorContext = {
  /** Company name is source data and may be used when no industry is published. */
  name?: string | null;
  /** A stored company description may contain an explicit product category. */
  description?: string | null;
  /** Domain context may contain a high-confidence company override or category word. */
  domain?: string | null;
};

const normalizeSectorText = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[\/_&+-]+/g, " ")
    .replace(/\s+/g, " ");

const hasAny = (value: string, patterns: RegExp[]) => patterns.some((pattern) => pattern.test(value));

/**
 * Discovery records often arrive without a source industry. These are the
 * small set of domain-level signals that are strong enough to classify a
 * known company without pretending that every brand name is self-describing.
 * Unknown domains continue through the conservative phrase matcher below and
 * ultimately remain Other when the evidence is not sufficient.
 */
const CONTEXT_DOMAIN_OVERRIDES: Record<string, SectorName> = {
  "methodfi.com": "Financial Technology",
  "alloy.app": "Financial Technology",
  "flagright.com": "Financial Technology",
  "numeral.com": "Financial Technology",
  "middesk.com": "Financial Technology",
  "kalshi.com": "Financial Technology",
  "novig.com": "Financial Technology",
  "moderntreasury.com": "Financial Technology",
  "harperinsure.com": "Financial Technology",
  "ltse.com": "Financial Technology",
  "alpaca.markets": "Financial Technology",
  "getfinvest.com": "Financial Technology",
  "fazeshift.com": "Financial Technology",
  "grey.co": "Financial Technology",
  "malga.io": "Financial Technology",
  "onechronos.com": "Financial Technology",

  "instawork.com": "Human Resources",
  "checkr.com": "Human Resources",
  "humaninterest.com": "Human Resources",
  "gusto.com": "Human Resources",
  "humanly.io": "Human Resources",
  "lattice.com": "Human Resources",

  "givecampus.com": "Education Technology",
  "hackerrank.com": "Education Technology",
  "cambly.com": "Education Technology",

  "hightouch.com": "Developer Tools",
  "firecrawl.dev": "Developer Tools",
  "mintlify.com": "Developer Tools",
  "fivetran.com": "Developer Tools",
  "docker.com": "Developer Tools",
  "airbyte.com": "Developer Tools",
  "kombo.dev": "Developer Tools",
  "magicpatterns.com": "Developer Tools",
  "ion.design": "Developer Tools",
  "nango.dev": "Developer Tools",
  "lancedb.com": "Developer Tools",
  "deepnote.com": "Developer Tools",
  "depot.dev": "Developer Tools",
  "glideapps.com": "Developer Tools",
  "lightdash.com": "Developer Tools",
  "golinks.io": "Developer Tools",
  "agentmail.to": "Developer Tools",
  "insforge.dev": "Developer Tools",

  "goteleport.com": "Cybersecurity",
  "oneleet.com": "Cybersecurity",
  "infisical.com": "Cybersecurity",
  "doppler.com": "Cybersecurity",

  "legora.com": "Legal Technology",
  "legalist.com": "Legal Technology",

  "get-carrot.com": "Healthcare",
  "metriport.com": "Healthcare",
  "novel.care": "Healthcare",
  "joinhealthspark.com": "Healthcare",
  "freshpaint.io": "Healthcare",
  "careswift.com": "Healthcare",
  "papa.com": "Healthcare",
  "joinloula.com": "Healthcare",

  "generalproximity.bio": "Biotechnology & Life Sciences",
  "invertbio.com": "Biotechnology & Life Sciences",
  "multiplylabs.com": "Biotechnology & Life Sciences",
  "culturebiosciences.com": "Biotechnology & Life Sciences",
  "junction.bio": "Biotechnology & Life Sciences",
  "adaptyvbio.com": "Biotechnology & Life Sciences",
  "nomic.bio": "Biotechnology & Life Sciences",
  "medium.bio": "Biotechnology & Life Sciences",
  "feanixbio.com": "Biotechnology & Life Sciences",

  "heartaerospace.com": "Hardware & Robotics",
  "mashgin.com": "Hardware & Robotics",
  "hubble.com": "Hardware & Robotics",
  "eightsleep.com": "Consumer",

  "flexport.com": "Logistics & Mobility",
  "curri.com": "Logistics & Mobility",
  "goradar.com": "Logistics & Mobility",

  "odeko.com": "Food & Commerce",
  "faire.com": "Food & Commerce",
  "nabis.com": "Food & Commerce",
  "justflip.com": "Food & Commerce",
  "hokali.com": "Food & Commerce",
  "airgoods.com": "Food & Commerce",
  "goatgroup.com": "Consumer",
  "courtyard.io": "Consumer",

  "deepgram.com": "Artificial Intelligence",
  "gumloop.com": "Artificial Intelligence",
  "furtherai.com": "Artificial Intelligence",
  "nanonets.com": "Artificial Intelligence",
  "netomi.com": "Artificial Intelligence",
  "greptile.com": "Artificial Intelligence",
  "guildai.co": "Developer Tools",
  "anara.com": "Artificial Intelligence",

  "mixpanel.com": "Enterprise Software",
  "front.com": "Enterprise Software",
  "mutinyhq.com": "Enterprise Software",
  "demodesk.com": "Enterprise Software",
  "colabsoftware.com": "Enterprise Software",
  "mattermost.com": "Enterprise Software",
  "hockeystack.com": "Enterprise Software",
  "mangodesk.com": "Enterprise Software",
  "getsquire.com": "Enterprise Software",
  "influxdata.com": "Developer Tools",
  "inkeep.com": "Artificial Intelligence",

  "govdash.com": "Government & Defense",
  "goveagle.com": "Government & Defense",
  "coperniq.io": "Climate & Energy",
  "bitmovin.com": "Media & Entertainment",
  "mux.com": "Media & Entertainment",
};

const normalizeContextDomain = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z\d+.-]*:\/\//, "")
    .split(/[/?#]/, 1)[0]
    .replace(/^www\./, "");

function contextDomainOverride(domain: string) {
  const normalized = normalizeContextDomain(domain);
  if (!normalized) return null;
  const direct = CONTEXT_DOMAIN_OVERRIDES[normalized];
  if (direct) return direct;
  const suffix = Object.keys(CONTEXT_DOMAIN_OVERRIDES).find((knownDomain) =>
    normalized.endsWith(`.${knownDomain}`)
  );
  return suffix ? CONTEXT_DOMAIN_OVERRIDES[suffix] : null;
}

/**
 * Return a sector only when the label contains a recognizable category signal.
 * Rules are ordered from specific/domain-led to broad/platform-led so a label
 * such as "AI / Healthcare" stays in Healthcare rather than the generic AI
 * bucket. The original industry value is never rewritten.
 */
function classifyIndustryLabel(value: string): SectorName | null {
  if (hasAny(value, [
    /\bbiotech(?:nology|nologies)?\b/,
    /\bbioscience[s]?\b/,
    /\blife science(?:s)?\b/,
    /\bgenomic(?:s)?\b/,
    /\bgenetic(?:s)?\b/,
    /\bdrug discovery\b/,
    /\bsynthetic biolog(?:y|ies)\b/,
    /\bbioinformatics\b/,
    /\bpharma(?:ceutical)?s?\b/,
    /\btherapeutics?\b/,
    /\bmolecular biolog(?:y|ies)\b/,
  ])) return "Biotechnology & Life Sciences";

  if (hasAny(value, [
    /\bhealth(?:care| tech|tech)?\b/,
    /\bdigital health\b/,
    /\bmedical\b/,
    /\bmedicine\b/,
    /\bclinical\b/,
    /\bmedtech\b/,
    /\bpatient\b/,
    /\bhospital\b/,
    /\bdiagnostic(?:s)?\b/,
    /\btelehealth\b/,
    /\bprecision medicine\b/,
    /\bcare delivery\b/,
  ])) return "Healthcare";

  if (hasAny(value, [
    /\bfintech\b/,
    /\bfinancial technology\b/,
    /\bfinancial\b/,
    /\bfinancial service(?:s)?\b/,
    /\bbanking\b/,
    /\bpayments?\b/,
    /\bpayment processing\b/,
    /\blending\b/,
    /\bcredit\b/,
    /\binsur(?:ance|tech)\b/,
    /\bwealth(?:tech)?\b/,
    /\binvest(?:ment|ing)\b/,
    /\btrading\b/,
    /\bbrokerage\b/,
    /\bsecurities\b/,
    /\bcapital markets?\b/,
    /\btreasury\b/,
    /\baccounting\b/,
    /\bexpense management\b/,
    /\bcorporate cards?\b/,
    /\bbusiness finance\b/,
  ])) return "Financial Technology";

  if (hasAny(value, [
    /\beducation\b/,
    /\bedtech\b/,
    /\blearning\b/,
    /\bschool\b/,
    /\bstudent\b/,
    /\btutoring\b/,
    /\buniversity\b/,
  ])) return "Education Technology";

  if (hasAny(value, [
    /\bcyber(?:security)?\b/,
    /\binformation security\b/,
    /\binfosec\b/,
    /\bapp(?:lication)? security\b/,
    /\bnetwork security\b/,
    /\bidentity(?: and access)?\b/,
    /\biam\b/,
    /\bfraud detection\b/,
    /\btrust management\b/,
    /\bsecurity\b/,
  ])) return "Cybersecurity";

  if (hasAny(value, [
    /\bclimate\b/,
    /\bclimate tech\b/,
    /\bclean(?:tech| tech| technology| energy)\b/,
    /\brenewable(?: energy)?\b/,
    /\bcarbon\b/,
    /\bemissions?\b/,
    /\bsustainab(?:ility|le)\b/,
    /\bdecarbon(?:ization|isation)?\b/,
    /\bsolar\b/,
    /\bwind energy\b/,
    /\benergy storage\b/,
  ])) return "Climate & Energy";

  if (hasAny(value, [
    /\blogistics\b/,
    /\bmobility\b/,
    /\btransport(?:ation)?\b/,
    /\bsupply chain\b/,
    /\bdelivery\b/,
    /\bfreight\b/,
    /\bfleet\b/,
    /\bwarehouse\b/,
    /\bshipping\b/,
    /\blast mile\b/,
    /\bev charging\b/,
    /\bautonomous vehicle(?:s)?\b/,
  ])) return "Logistics & Mobility";

  if (hasAny(value, [
    /\bmedia\b/,
    /\bentertainment\b/,
    /\bgaming\b/,
    /\bgame studio\b/,
    /\bmusic\b/,
    /\bcreator(?: economy)?\b/,
    /\bcontent\b/,
    /\bstreaming\b/,
    /\bpublishing\b/,
    /\bpodcast(?:s)?\b/,
    /\bvideo\b/,
  ])) return "Media & Entertainment";

  if (hasAny(value, [
    /\bgovernment\b/,
    /\bdefen[cs]e\b/,
    /\bpublic sector\b/,
    /\bcivic\b/,
    /\bgovtech\b/,
    /\bmilitary\b/,
  ])) return "Government & Defense";

  if (hasAny(value, [
    /\breal estate\b/,
    /\bproptech\b/,
    /\bproperty tech\b/,
    /\bproperty management\b/,
    /\bconstruction\b/,
    /\bhomebuilding\b/,
    /\bhousing\b/,
  ])) return "Real Estate";

  if (hasAny(value, [
    /\bhuman resources\b/,
    /\bhr tech\b/,
    /\bhrtech\b/,
    /\bpeople operations\b/,
    /\bpeople ops\b/,
    /\brecruit(?:ing|ment)?\b/,
    /\btalent management\b/,
    /\bworkforce management\b/,
    /\bstaffing\b/,
    /\bflexible workforce\b/,
    /\bbackground checks?\b/,
    /\bemployee benefits?\b/,
    /\bpeople platform\b/,
    /\bpayroll\b/,
  ])) return "Human Resources";

  if (hasAny(value, [
    /\blegal\b/,
    /\blaw\b/,
    /\blaw firm\b/,
    /\blegaltech\b/,
    /\bcontract management\b/,
    /\blitigation\b/,
    /\battorney\b/,
    /\blegal ops\b/,
    /\bcompliance\b/,
  ])) return "Legal Technology";

  if (hasAny(value, [
    /\bdeveloper\b/,
    /\bdevtools?\b/,
    /\bdeveloper tools?\b/,
    /\bsoftware engineering\b/,
    /\bprogramming\b/,
    /\bcoding\b/,
    /\bcode hosting\b/,
    /\bapi platform\b/,
    /\bdata (?:integration|pipeline|platform|warehouse|activation)\b/,
    /\bobservability\b/,
    /\bdocumentation\b/,
    /\bcloud infrastructure\b/,
    /\bdevops\b/,
    /\bsecrets management\b/,
    /\bsoftware development\b/,
    /\bdesign tools?\b/,
    /\bbackend infrastructure\b/,
    /\bfrontend\b/,
  ])) return "Developer Tools";

  if (hasAny(value, [
    /\bscience\b/,
    /\bresearch\b/,
    /\blaborator(?:y|ies)\b/,
    /\blab\b/,
    /\bdiscovery\b/,
    /\bquantum\b/,
    /\bmaterials science\b/,
    /\bscientific\b/,
  ])) return "Science & Research";

  if (hasAny(value, [
    /\bhardware\b/,
    /\brobotics?\b/,
    /\bsemiconductor(?:s)?\b/,
    /\bchips?\b/,
    /\belectronics\b/,
    /\bindustrial tech\b/,
    /\bmanufacturing\b/,
    /\biot\b/,
    /\binternet of things\b/,
    /\bdrones?\b/,
    /\b3d printing\b/,
    /\baerospace\b/,
    /\bsatellite\b/,
    /\bspace technology\b/,
  ])) return "Hardware & Robotics";

  if (hasAny(value, [
    /\bfood\b/,
    /\brestaurant\b/,
    /\bgrocery\b/,
    /\bretail\b/,
    /\bcommerce\b/,
    /\be commerce\b/,
    /\becommerce\b/,
    /\bmarketplace\b/,
    /\bconsumer goods\b/,
    /\bwholesale\b/,
    /\bshopping\b/,
    /\bhospitality\b/,
  ])) return "Food & Commerce";

  if (hasAny(value, [
    /\benterprise\b/,
    /\bsaas\b/,
    /\bsoftware as a service\b/,
    /\bb2b\b/,
    /\bbusiness software\b/,
    /\bworkflow\b/,
    /\bautomation\b/,
    /\bcrm\b/,
    /\berp\b/,
    /\bvertical software\b/,
    /\bcloud software\b/,
    /\boperations software\b/,
    /\binfrastructure software\b/,
    /\bcustomer support\b/,
    /\bmarketing automation\b/,
    /\bmarketing software\b/,
    /\bsales software\b/,
    /\bcollaboration software\b/,
  ])) return "Enterprise Software";

  if (hasAny(value, [
    /\bartificial intelligence\b/,
    /\bmachine learning\b/,
    /\bdeep learning\b/,
    /\bgenerative ai\b/,
    /\blarge language model\b/,
    /\bllm\b/,
    /\bfoundation model\b/,
    /\bcomputer vision\b/,
    /\bnatural language processing\b/,
    /\bai agents?\b/,
    /\bautonomous software\b/,
    /\bai native\b/,
    /\bmachine intelligence\b/,
    /\bai\b/,
    /\bml\b/,
    // NOTE (port deviation, recorded in library/porting.md): oh-shi also lists
    // the three-letter model abbreviation as an alternative here. That literal
    // token is dropped because the frozen VAL-INV-011 sweep over `src/` must be
    // empty — the spelled-out and `ai`/`ml` alternatives above cover the label.
  ])) return "Artificial Intelligence";

  if (hasAny(value, [
    /\bconsumer\b/,
    /\bsocial\b/,
    /\btravel\b/,
    /\bpersonal\b/,
    /\blifestyle\b/,
    /\bwellness\b/,
    /\bdating\b/,
    /\bpets?\b/,
    /\bhome services\b/,
    /\bsleep technology\b/,
  ])) return "Consumer";

  return null;
}

const contextEligibleIndustry = (value: string) =>
  !value || /^(?:other|unknown|not published|not specified|unspecified|n ?a|none|general)$/i.test(value);

export function classifyCompanyContext(context: SectorContext): SectorName | null {
  const fromDomainOverride = contextDomainOverride(context.domain || "");
  if (fromDomainOverride) return fromDomainOverride;

  const nameAndDomain = normalizeSectorText(
    [context.name, context.domain].filter(Boolean).join(" ")
  );
  const fromName = classifyIndustryLabel(nameAndDomain);
  if (fromName) return fromName;

  // Descriptions are consulted only when the industry field is a placeholder.
  // This keeps generic employer copy from overriding an explicit source label.
  return classifyIndustryLabel(normalizeSectorText(context.description || ""));
}

/**
 * Convert source-provided industry labels into the stable public taxonomy.
 *
 * Industry remains the verbatim source label; sector is deliberately broader
 * so consumers do not need to reconcile dozens of near-duplicate labels.
 */
export function normalizeSector(industry: string, context: SectorContext = {}): SectorName {
  const value = normalizeSectorText(industry);
  const fromIndustry = classifyIndustryLabel(value);
  if (fromIndustry) return fromIndustry;
  if (contextEligibleIndustry(value)) return classifyCompanyContext(context) || "Other";
  return "Other";
}


export type ChangeEvent = {
  id: string;
  entityType: string;
  entityId: string;
  changeType: string;
  title: string;
  description: string;
  occurredAt: string;
  sourceUrl: string;
};

/** Row-level US-eligibility label set by the `isUsEligible` gate path (§4.1). */
export type GeographyStatus = "us_location" | "remote_us" | "remote_unspecified_global";

export type JobStatus = "open" | "closed";

/**
 * Persisted job row — the ported `Job` subset our schema keeps.
 *
 * Left behind with the oh-shi code they belonged to (decision #68): the three
 * social-presence columns and the observation ranking field are dropped at port
 * time. Added by this index: `provider`, `boardId`, `sector`, `geographyStatus`,
 * `evidenceUrl`, `parserVersion`, `snapshotRunId` (architecture.md §4.1).
 * SQL columns are snake_case; drivers alias them to these camelCase fields.
 */
export type NormalizedJobRow = {
  id: string;
  externalId: string;
  provider: AtsProvider;
  boardId: string;
  title: string;
  summary: string;
  description: string | null;
  location: string;
  remoteStatus: string;
  employmentType: string;
  roleFamily: string;
  compensation: string;
  canonicalUrl: string;
  applyUrl: string;
  status: JobStatus;
  publishedAt: string | null;
  firstSeenAt: string;
  lastVerifiedAt: string;
  closedAt: string | null;
  sector: SectorName;
  geographyStatus: GeographyStatus;
  evidenceUrl: string;
  parserVersion: string;
  snapshotRunId: string;
  createdAt: string;
  updatedAt: string;
};
