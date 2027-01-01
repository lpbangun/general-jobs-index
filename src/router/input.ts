// The five tools and the hand-written check of their input (contract sections 2 and 3).
// `tools/list` returns TOOLS as it stands, and parseInput checks against the same schema objects.
import { normaliseTown } from "./towns";
import { RouterError, type JobType, type Place } from "./types";
import { wordsOf } from "./words";

const STATES = (
  "AK AL AR AZ CA CO CT DC DE FL GA HI IA ID IL IN KS KY LA MA MD ME MI MN MO MS MT NC ND NE NH NJ NM NV NY " +
  "OH OK OR PA PR RI SC SD TN TX UT VA VT WA WI WV WY"
).split(" ");
/** Every partition in its fixed order, which also orders results of the same minute. */
export const PARTITIONS: readonly Place[] = [...STATES, "REMOTE", "UNKNOWN"];

export const MAX_BODY_BYTES = 8192;
const MAX_TEXT = 80;
const MAX_WORDS_PER_TITLE = 8;
const MAX_TITLE_WORDS = 24;

export type ToolName = "search_jobs" | "find_employers" | "check_jobs" | "search_recipes" | "related_titles";

export interface NearInput { town: string; state: Place; miles: number }
export interface SearchInput {
  titles: string[];
  states: Place[];
  near?: NearInput;
  days: number;
  type?: JobType;
  type_strict: boolean;
  exclude_title_words: string[];
  max_per_employer: number;
  limit: number;
  cursor?: string;
}
export interface EmployersInput { titles: string[]; states: Place[]; near?: NearInput; days: number; limit: number }
export interface CheckInput { urls: string[] }
export interface RecipesInput {
  titles: string[];
  place?: { town?: string; state: Place };
  remote: boolean;
  days: number;
  type?: JobType;
}
export interface TitlesInput { titles: string[] }

export interface Inputs {
  search_jobs: SearchInput;
  find_employers: EmployersInput;
  check_jobs: CheckInput;
  search_recipes: RecipesInput;
  related_titles: TitlesInput;
}

interface Described { description?: string }
interface TextSchema extends Described { type: "string"; minLength?: number; maxLength?: number; enum?: readonly string[] }
interface NumberSchema extends Described { type: "integer" | "number"; minimum: number; maximum: number; default?: number }
interface BooleanSchema extends Described { type: "boolean"; default?: boolean }
interface ListSchema extends Described {
  type: "array"; items: TextSchema; minItems?: number; maxItems: number; uniqueItems?: boolean; default?: string[];
}
export interface ObjectSchema extends Described {
  type: "object"; properties: Record<string, Schema>; required: readonly string[]; additionalProperties: false;
}
type Schema = TextSchema | NumberSchema | BooleanSchema | ListSchema | ObjectSchema;

export interface Tool {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: ObjectSchema;
  annotations: { readOnlyHint: true; destructiveHint: false; idempotentHint: true; openWorldHint: boolean };
}

const object = (properties: Record<string, Schema>, required: string[], description?: string): ObjectSchema => ({
  type: "object",
  ...(description === undefined ? {} : { description }),
  properties,
  required,
  additionalProperties: false,
});

const titles = (description: string): ListSchema => ({
  type: "array", items: { type: "string", minLength: 1, maxLength: MAX_TEXT }, minItems: 1, maxItems: 6, description,
});
const SEARCH_TITLES = titles(
  "Job titles. A job matches a title when its own title has all of that title's words, so short titles find more. " +
    "At most 8 different words each and 24 in all.",
);
const SEARCH_STATES: ListSchema = {
  type: "array",
  items: { type: "string", enum: PARTITIONS, description: "a two-letter state code in capitals, DC, PR, REMOTE or UNKNOWN" },
  minItems: 1,
  maxItems: 3,
  uniqueItems: true,
  description: "State codes, DC, PR, REMOTE (remote jobs) or UNKNOWN (jobs whose state is not clear).",
};
const STATE: TextSchema = { type: "string", enum: STATES, description: "a two-letter state code in capitals, DC or PR" };
const TOWN: TextSchema = { type: "string", minLength: 1, maxLength: MAX_TEXT, description: "Town name without the state." };
const NEAR = object(
  { town: TOWN, state: STATE, miles: { type: "number", minimum: 0, maximum: 100, default: 25 } },
  ["town", "state"],
  "Keep only jobs in towns this close, in a straight line. Applies to near.state, which must be in states; others are not filtered.",
);
const TYPE: TextSchema = { type: "string", enum: ["full", "part", "contract", "temporary", "intern"] };
const days = (standard: number): NumberSchema => ({
  type: "integer", minimum: 1, maximum: 30, default: standard, description: "Only jobs new in the last this many days, by each job's date: the employer's, or when the posting was first seen if that is earlier or no date is given.",
});

const annotations = (openWorldHint: boolean): Tool["annotations"] => ({
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint,
});

export const TOOLS: Tool[] = [
  {
    name: "search_jobs",
    title: "Search US jobs",
    description:
      "Find US job postings of the last 30 days by title and state, newest first. Start here. Up to 6 titles and 3 states a call; " +
      "a very large search is refused with advice on how to split it. Results come from a daily index, so use check_jobs before showing a job.",
    inputSchema: object(
      {
        titles: SEARCH_TITLES,
        states: SEARCH_STATES,
        near: NEAR,
        days: days(14),
        type: { ...TYPE, description: "Keeps jobs of this type and jobs that state no type." },
        type_strict: { type: "boolean", default: false, description: "With type: also drop jobs that state no type." },
        exclude_title_words: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: MAX_TEXT },
          maxItems: 6,
          default: [],
          description: "Single words. Jobs with any of them in the title are left out.",
        },
        max_per_employer: {
          type: "integer", minimum: 1, maximum: 40, default: 3,
          description: "Jobs shown per employer on a page. Others are counted in held_back and not shown on later pages.",
        },
        limit: { type: "integer", minimum: 1, maximum: 40, default: 25 },
        cursor: { type: "string", minLength: 1, maxLength: MAX_TEXT, description: "next_cursor of the page before, with all other input unchanged." },
      },
      ["titles", "states"],
    ),
    annotations: annotations(false),
  },
  {
    name: "find_employers",
    title: "Find hiring employers",
    description:
      "List the employers with the most recent postings for these titles in these states, with a short summary of what they post and, " +
      "where known, a link to their job board. Use it to find places to apply directly. At most 15 a call.",
    inputSchema: object(
      {
        titles: SEARCH_TITLES,
        states: SEARCH_STATES,
        near: NEAR,
        days: days(14),
        limit: { type: "integer", minimum: 1, maximum: 15, default: 10 },
      },
      ["titles", "states"],
    ),
    annotations: annotations(false),
  },
  {
    name: "check_jobs",
    title: "Check job postings now",
    description:
      "Look at up to 6 live postings and say whether each is open, closed or unknown. Use it on every job you are about to show. " +
      "Works for Greenhouse, Lever, Ashby, Workday and Paylocity addresses; others are unknown, so open those yourself.",
    inputSchema: object(
      {
        urls: {
          type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 6,
          description: "Posting addresses, as given in url by search_jobs.",
        },
      },
      ["urls"],
    ),
    annotations: annotations(true),
  },
  {
    name: "search_recipes",
    title: "Links to other job sites",
    description:
      "Make ready-to-open search links for LinkedIn, Indeed, Google Jobs, USAJOBS and the state job bank, which this index does not cover. " +
      "Nothing is fetched or checked. Links are made for the first 3 titles.",
    inputSchema: object(
      {
        titles: titles("Job titles, most important first."),
        place: object({ town: TOWN, state: STATE }, ["state"]),
        remote: { type: "boolean", default: false },
        days: days(7),
        type: TYPE,
      },
      ["titles"],
    ),
    annotations: annotations(false),
  },
  {
    name: "related_titles",
    title: "Related job titles",
    description:
      "Give other titles used for the same occupations (O*NET), up to 12 for each title. Use it to widen a search, and choose only those that fit the person.",
    inputSchema: object({ titles: titles("Job titles, written in the usual way, such as registered nurse.") }, ["titles"]),
    annotations: annotations(false),
  },
];

function refuse(message: string, next_step = "Correct this input and send the call again."): never {
  throw new RouterError("bad_input", message, next_step);
}

function characters(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

const range = (low: number, high: number, unit: string) => (low === 0 ? `at most ${high} ${unit}` : `${low} to ${high} ${unit}`);

/** Returns the value with defaults filled in, or refuses. */
function check(schema: Schema, value: unknown, name: string): unknown {
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return refuse(`${name} must be text.`);
      if (schema.enum && !schema.enum.includes(value)) {
        return refuse(`${name} must be ${schema.enum.length > 10 ? schema.description : `one of ${schema.enum.join(", ")}`}.`);
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) return refuse(`${name} must not be empty.`);
      if (schema.maxLength !== undefined && characters(value) > schema.maxLength) {
        return refuse(`${name} is longer than ${schema.maxLength} characters.`);
      }
      return value;
    }
    case "integer":
    case "number": {
      const whole = schema.type === "integer";
      if (typeof value !== "number" || !(value >= schema.minimum && value <= schema.maximum) || (whole && !Number.isInteger(value))) {
        return refuse(`${name} must be a ${whole ? "whole " : ""}number from ${schema.minimum} to ${schema.maximum}.`);
      }
      return value;
    }
    case "boolean":
      return typeof value === "boolean" ? value : refuse(`${name} must be true or false.`);
    case "array": {
      if (!Array.isArray(value)) return refuse(`${name} must be a list.`);
      const least = schema.minItems ?? 0;
      if (value.length < least || value.length > schema.maxItems) {
        return refuse(`${name} must have ${range(least, schema.maxItems, "entries")}.`);
      }
      const list = value.map((item, i) => check(schema.items, item, `${name}[${i}]`));
      if (schema.uniqueItems && new Set(list).size < list.length) return refuse(`${name} names the same entry twice.`);
      return list;
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse(`${name} must be an object.`);
      const fields = Object.keys(schema.properties);
      const extra = Object.keys(value).find((field) => !fields.includes(field));
      if (extra !== undefined) {
        return refuse(`${name} has an unknown field, ${JSON.stringify(extra.slice(0, 40))}. Its fields are ${fields.join(", ")}.`);
      }
      const result: Record<string, unknown> = {};
      for (const field of fields) {
        const given = Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined;
        const part = schema.properties[field]!;
        if (given !== undefined) result[field] = check(part, given, name === "input" ? field : `${name}.${field}`);
        else if (schema.required.includes(field)) return refuse(`${name} needs ${field}.`);
        else if ("default" in part) result[field] = part.default;
      }
      return result;
    }
  }
}

function checkTitles(list: string[]): void {
  const all = new Set<string>();
  list.forEach((title, i) => {
    const words = new Set(wordsOf(title));
    if (words.size === 0) refuse(`titles[${i}] has no word to search for.`, "Give each title at least one word such as nurse; and, of, the, for, in, at do not count.");
    if (words.size > MAX_WORDS_PER_TITLE) refuse(`titles[${i}] has more than ${MAX_WORDS_PER_TITLE} different words.`, "Shorten the title to the words that matter.");
    for (const word of words) all.add(word);
  });
  if (all.size > MAX_TITLE_WORDS) {
    refuse(`The titles have more than ${MAX_TITLE_WORDS} different words together.`, "Send fewer or shorter titles, and the rest in a second call.");
  }
}

function checkNear(near: NearInput | undefined, states: Place[]): void {
  if (!near) return;
  if (normaliseTown(near.town) === "") refuse("near.town has no letters or digits.");
  if (!states.includes(near.state)) refuse(`near.state is ${near.state}, which is not in states.`, `Add ${near.state} to states, or leave out near.`);
}

/** Checks a tool's input and fills in its defaults. Throws RouterError `bad_input`. */
export function parseInput<Name extends ToolName>(toolName: Name, value: unknown): Inputs[Name] {
  const tool = TOOLS.find((one) => one.name === toolName);
  if (!tool) return refuse("There is no tool of that name.", `Use one of ${TOOLS.map((one) => one.name).join(", ")}.`);
  const input = check(tool.inputSchema, value, "input") as Partial<SearchInput>;
  if (input.titles) checkTitles(input.titles);
  if (input.states) checkNear(input.near, input.states);
  input.exclude_title_words?.forEach((entry, i) => {
    if (wordsOf(entry).length !== 1) {
      refuse(`exclude_title_words[${i}] must be exactly one word.`, "Give each excluded word as its own entry; and, of, the, for, in, at do not count.");
    }
  });
  return input as Inputs[Name];
}
