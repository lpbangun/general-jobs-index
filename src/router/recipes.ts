// Search recipe links (contract section 3). Nothing here fetches.
import type { JobType, RecipesResult } from "./types";
import stateBanksJson from "./state-banks.json" with { type: "json" };

export const STATE_NAMES: Record<string, string> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  PR: "Puerto Rico",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
};

type StateBank = { name: string; url: string };
const STATE_BANKS = stateBanksJson as Record<string, StateBank>;

const LINKEDIN_TYPES: Record<JobType, string> = {
  full: "F",
  part: "P",
  contract: "C",
  temporary: "T",
  intern: "I",
};

const QUERY_TYPE_WORDS: Record<JobType, string> = {
  full: "full time",
  part: "part time",
  contract: "contract",
  temporary: "temporary",
  intern: "internship",
};

const encoder = new TextEncoder();

function percentEncode(value: string): string {
  let encoded = "";
  for (const byte of encoder.encode(value)) {
    const unreserved =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f ||
      byte === 0x7e;
    encoded += unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

const UNCHECKED = "Not checked by us.";
const UNDER_TEN = "Its 'Under 10 applicants' filter shows jobs few people have applied to.";

function setYourself(filters: string[]): string {
  return filters.length === 0 ? "" : ` Set these yourself: ${filters.join(", ")}.`;
}

function manualFilters(remote: boolean, type: JobType | undefined): string[] {
  const filters: string[] = [];
  if (remote) filters.push("remote");
  filters.push("days");
  if (type) filters.push("type");
  return filters;
}

export function buildRecipes(input: {
  titles: string[];
  place?: { town?: string; state: string };
  remote?: boolean;
  days?: number;
  type?: JobType;
}): RecipesResult["recipes"] {
  const titles = input.titles.slice(0, 3);
  const place = input.place;
  const stateCode = place?.state.toUpperCase();
  const stateName = stateCode ? (STATE_NAMES[stateCode] ?? stateCode) : "";
  const town = place?.town;
  const where = place ? (town ? `${town}, ${stateCode}` : stateName) : "";
  const days = input.days ?? 7;
  const remote = input.remote === true;
  const type = input.type;
  const manual = manualFilters(remote, type);

  const recipes: RecipesResult["recipes"] = [];

  for (const title of titles) {
    const placeLabel = place ? (town ? `near ${town}, ${stateCode}` : `in ${stateName}`) : "in the United States";

    const linkedInLocation = place ? where : "United States";
    const linkedInUrl =
      `https://www.linkedin.com/jobs/search/?keywords=${percentEncode(title)}` +
      `&location=${percentEncode(linkedInLocation)}&sortBy=DD` +
      (remote ? "&f_WT=2" : "") +
      `&f_TPR=r${days * 86400}` +
      (type ? `&f_JT=${LINKEDIN_TYPES[type]}` : "");
    recipes.push({
      site: "LinkedIn",
      label: `LinkedIn: ${title} ${placeLabel}`,
      url: linkedInUrl,
      note: `${UNCHECKED} ${UNDER_TEN}`,
    });

    const indeedQuery = title + (place && remote ? " remote" : "") + (type ? ` ${QUERY_TYPE_WORDS[type]}` : "");
    const indeedLocation = place ? where : remote ? "Remote" : "";
    const indeedUrl =
      `https://www.indeed.com/jobs?q=${percentEncode(indeedQuery)}` +
      `&l=${percentEncode(indeedLocation)}&sort=date&fromage=${days}`;
    recipes.push({
      site: "Indeed",
      label: `Indeed: ${title} ${placeLabel}`,
      url: indeedUrl,
      note: UNCHECKED,
    });

    let googleQuery = `${title} jobs`;
    if (remote) googleQuery += " remote";
    if (type) googleQuery += ` ${QUERY_TYPE_WORDS[type]}`;
    if (place) googleQuery += ` near ${where}`;
    const googleUrl = `https://www.google.com/search?udm=8&q=${percentEncode(googleQuery)}`;
    recipes.push({
      site: "Google Jobs",
      label: `Google Jobs: ${title} ${placeLabel}`,
      url: googleUrl,
      note: `${UNCHECKED}${setYourself(["days"])}`,
    });

    let usaJobsUrl = `https://www.usajobs.gov/Search/Results?k=${percentEncode(title)}`;
    if (place) usaJobsUrl += `&l=${percentEncode(where)}`;
    recipes.push({
      site: "USAJOBS",
      label: `USAJOBS: ${title} ${placeLabel}`,
      url: usaJobsUrl,
      note: `${UNCHECKED}${setYourself(manual)}`,
    });
  }

  if (place) {
    const bank = STATE_BANKS[stateCode!]!;
    recipes.push({
      site: "State job bank",
      label: `State job bank: ${titles.join(", ")} in ${stateName}`,
      url: bank.url,
      note: `${UNCHECKED}${setYourself(manual)} Search for: ${titles.join(", ")}.`,
    });
  }

  return recipes;
}
