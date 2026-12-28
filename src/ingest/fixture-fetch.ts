// OFFLINE fixture mode for local seeding and CLI verification.
//
// `--fixtures` serves every approved board's payload from the checked-in fixture
// jail (`fixtures/providers/…`) instead of the network, so an M1 cycle can seed
// the local wrangler D1 with zero outbound requests. Real cycles never use this
// flag — `pnpm ingest` against `manifest/boards.json` fetches the live board
// exactly as the ported adapters do (the fixture path never rewrites headers,
// retries or pacing: it only replaces the transport).
//
// A fixture entry may name its own payload sequence (or a permanent failure
// status) — see `fixtureSteps`. Fixture payloads are read-only: the runner never
// writes a manifest back while a fixture lifecycle is in play.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AtsProvider } from "../lib/provider-types";
import type { ManifestBoard } from "./manifest";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURES_ROOT = fileURLToPath(new URL("../../fixtures/providers/", import.meta.url));
const DISCOVERY_BOARD_FIXTURES_ROOT = fileURLToPath(new URL("../../fixtures/discovery/boards/", import.meta.url));

/** Provider → fixture file (+ the content type the adapter gates on). */
const FIXTURE_FILES: Partial<Record<AtsProvider, { file: string; contentType: string }>> = {
  ashby: { file: "ashby.json", contentType: "application/json" },
  greenhouse: { file: "greenhouse.json", contentType: "application/json" },
  lever: { file: "lever.json", contentType: "application/json" },
  workable: { file: "workable.json", contentType: "application/json" },
  recruitee: { file: "recruitee.json", contentType: "application/json" },
  personio: { file: "personio-board.xml", contentType: "text/xml" },
  smartrecruiters: { file: "smartrecruiters.json", contentType: "application/json" },
};

export class FixtureModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureModeError";
  }
}

/** One transport substitution for a board refresh inside the fixture jail. */
export type FixtureStep =
  | { kind: "payload"; path: string }
  | { kind: "provider-default"; provider: AtsProvider }
  | { kind: "status"; status: number };

/**
 * The fixture transport steps for one board, in replay order.
 *
 * A declared payload history is replayed IN ORDER inside a single board refresh:
 * the earlier payloads are baseline refreshes, the LAST one is the cycle's own
 * payload. That is how the M1 fixture lifecycle reaches its confirmed closes
 * (and the ≥2 `job_closed` events sharing one `occurred_at` the read surfaces'
 * prelude needs) in one `pnpm ingest` invocation.
 *
 * A board may also declare `fail_run_key_prefixes`: in those cycles its
 * transport is a permanent failure instead of a payload — the fixture-jail
 * expression of the contract's `test:fail:*` freshness-hold scenario, where the
 * board under test must NOT be refreshed successfully.
 *
 * `payloads_by_run` (first matching prefix wins, same rule) selects a different
 * history for a later cycle: the fixture lifecycle uses it to serve a board its
 * CURRENT state instead of replaying the baseline payloads, which is what keeps
 * a second cycle from reopening what the first one closed and lets another
 * board's later payload open a genuinely new posting.
 */
export function fixtureSteps(entry: ManifestBoard, runKey: string): FixtureStep[] {
  const declaration = entry.fixture;
  if (declaration?.fail_run_key_prefixes?.some((prefix) => runKey.startsWith(prefix))) {
    return [{ kind: "status", status: 404 }];
  }
  if (declaration?.status !== undefined) return [{ kind: "status", status: declaration.status }];
  const scoped = declaration?.payloads_by_run
    ? Object.entries(declaration.payloads_by_run).find(([prefix]) => runKey.startsWith(prefix))?.[1]
    : undefined;
  const payloads = scoped ?? declaration?.payloads;
  if (payloads?.length) {
    return payloads.map((path) => ({ kind: "payload", path }));
  }
  if (entry.provider && /^[a-z0-9-]+$/i.test(entry.board_id ?? "")) {
    const path = `${entry.provider}/${entry.board_id}.json`;
    if (existsSync(`${DISCOVERY_BOARD_FIXTURES_ROOT}${path}`)) {
      return [{ kind: "payload", path: `fixtures/discovery/boards/${path}` }];
    }
  }
  // Only approved boards are ever refreshed, and an approved entry always
  // commits its provider; a fixture declaration without payloads needs it to
  // serve the provider's default fixture payload.
  if (!entry.provider) {
    throw new FixtureModeError(
      `fixture board "${entry.employer}" has no provider — fixture boards are approved boards.`,
    );
  }
  return [{ kind: "provider-default", provider: entry.provider }];
}

/** Read a checked-in fixture payload, refusing any path outside the repo jail. */
function readFixturePayload(path: string): string {
  const resolved = fileURLToPath(new URL(path, pathToFileURL(REPO_ROOT)));
  if (!resolved.startsWith(REPO_ROOT)) {
    throw new FixtureModeError(`fixture payload ${path} escapes the repository.`);
  }
  try {
    return readFileSync(resolved, "utf8");
  } catch {
    throw new FixtureModeError(`fixture payload ${path} is missing.`);
  }
}

/** A `fetch` implementation serving one specific checked-in payload file. */
export function fixturePayloadFetcher(path: string): typeof fetch {
  return (async () =>
    new Response(readFixturePayload(path), {
      status: 200,
      headers: { "content-type": path.endsWith(".xml") ? "text/xml" : "application/json" },
    })) as typeof fetch;
}

/**
 * A `fetch` implementation that always fails with `status`.
 *
 * This is the fixture-jail "board configured to fail" (VAL-READ-042): the
 * failure is permanent (never a 2xx), so the refresh records a failed attempt,
 * leaves every job row untouched and never advances freshness.
 */
export function fixtureFailureFetcher(status: number): typeof fetch {
  return (async () =>
    new Response("", { status, headers: { "content-type": "application/json" } })) as typeof fetch;
}

/**
 * A `fetch` implementation serving the provider fixture for every request.
 *
 * A provider without a fixture is a hard error rather than an empty board: an
 * offline seed must never look like "this board has no jobs".
 */
export function fixtureFetcher(provider: AtsProvider): typeof fetch {
  const fixture = FIXTURE_FILES[provider];
  if (!fixture) {
    throw new FixtureModeError(
      `--fixtures has no offline payload for provider "${provider}"; run that board against the live endpoint instead.`,
    );
  }
  const path = `${FIXTURES_ROOT}${fixture.file}`;
  return (async () => {
    let body: string;
    try {
      body = readFileSync(path, "utf8");
    } catch {
      throw new FixtureModeError(`fixture payload ${fixture.file} is missing from fixtures/providers/.`);
    }
    return new Response(body, {
      status: 200,
      headers: { "content-type": fixture.contentType },
    });
  }) as typeof fetch;
}

/** Resolve the transport for one fixture step. */
export function fixtureStepFetcher(step: FixtureStep): typeof fetch {
  if (step.kind === "payload") return fixturePayloadFetcher(step.path);
  if (step.kind === "status") return fixtureFailureFetcher(step.status);
  return fixtureFetcher(step.provider);
}

