// Change feed surface: `GET /api/v1/changes` (architecture.md §8/§10, decision
// #4). The read semantics are the PORTED change feed verbatim —
// `src/lib/change-feed.ts` owns the cursor wire shape
// (`v1.<base64url({t,i})>`), the exclusive `(occurred_at, id)` tuple predicate,
// the 1..100 limit bounds, the `after` checkpoint and the 410
// `checkpoint_expired` message. This module only maps that result onto the API
// envelope:
//
//   * DB -> API field mapping (decision #14): the row's `change_type` is served
//     as `kind` and its `entity_id` as `job_id`. The ported `changeEventId`
//     keeps its SHORT kinds (`open|close|update`) inside the id — the long enum
//     is the row's `change_type`, never an id segment.
//   * `page.total` is the whole feed's row count, cursor-independent — the same
//     number the completeness walk compares against `COUNT(*) FROM changes`.
//   * `page.next_cursor` is null on the terminal page. The ported reader always
//     answers with a cursor (it echoes the checkpoint, or stamps the wall clock
//     when there is none), which would make a documented client walk loop
//     forever; the API answers "no more rows" instead while keeping the ported
//     cursor value and wire shape for every page that has one.
import type { D1Driver } from "../db/d1-driver";
import { ChangeFeedError, readChangeFeed } from "../lib/change-feed";
import { readWatermark } from "./search";
import { POLICY_DERIVED_METADATA_ONLY_SQL, SOURCE_ATTRIBUTION_SQL, projectedSourceAttribution } from "./rows";
import type { SourceAttribution } from "../discovery/source-attribution";

/** One event as the API serves it (decision #14 mapping applied). */
export type ChangeApiRow = {
  id: string;
  occurred_at: string;
  kind: string;
  job_id: string;
  title: string;
  description: string;
  source_url: string;
  discovery_source?: SourceAttribution;
};

/** The ported reader's row shape (its SQL aliases the snake_case columns). */
type PortedChangeRow = {
  id: string;
  entityType: string;
  entityId: string;
  changeType: string;
  title: string;
  description: string;
  occurredAt: string;
  sourceUrl: string;
};

export type ChangesResult = {
  rows: ChangeApiRow[];
  total: number;
  nextCursor: string | null;
  generatedAt: string;
};

export type ChangeFeedFailure = { status: number; code: string; message: string };

/**
 * API error codes for the ported messages (decision #4).
 *
 * The messages are the ported ones and never change; the codes are the API's
 * (a malformed cursor is `invalid_change_cursor`, an unknown parameter is
 * `unknown_parameter`, …). Matching on the exact ported text keeps the two
 * bindings independent: a code can never drift from the message it describes.
 */
const PORTED_ERROR_CODES: ReadonlyArray<readonly [string, string]> = [
  ["Invalid change cursor.", "invalid_change_cursor"],
  ["limit must be between 1 and 100.", "invalid_limit"],
  ["Use cursor or after, not both.", "invalid_parameter"],
  ["cursor must not be empty.", "invalid_parameter"],
  ["after must not be empty.", "invalid_parameter"],
  ["after must be an ISO-8601 timestamp with a time component.", "invalid_parameter"],
];

/** Map a ported `ChangeFeedError` onto its HTTP status + API error code. */
export function mapChangeFeedError(error: ChangeFeedError): ChangeFeedFailure {
  const message = error.message;
  if (error.code === "checkpoint_expired" || error.status === 410) {
    return { status: 410, code: "checkpoint_expired", message };
  }
  if (message.startsWith("Unknown change feed parameter")) {
    return { status: 400, code: "unknown_parameter", message };
  }
  if (message.startsWith('Parameter "')) {
    return { status: 400, code: "invalid_parameter", message };
  }
  const known = PORTED_ERROR_CODES.find(([text]) => text === message);
  return { status: 400, code: known ? known[1] : "invalid_request", message };
}

/** Map one ported change row onto the API shape (decision #14). */
export function projectChangeRow(row: PortedChangeRow, withholdDescription = false, credit: SourceAttribution | null = null): ChangeApiRow {
  return {
    id: row.id,
    occurred_at: row.occurredAt,
    kind: row.changeType,
    job_id: row.entityId,
    title: row.title,
    description: withholdDescription ? "" : row.description,
    source_url: row.sourceUrl,
    ...(credit ? { discovery_source: credit } : {}),
  };
}

/**
 * Run one `/api/v1/changes` request.
 *
 * Throws `ChangeFeedError` for every ported failure (the router maps it); a
 * 410 `checkpoint_expired` is thrown by the ported reader itself when the
 * checkpoint predates the retained history.
 */
export async function readChanges(db: D1Driver, params: URLSearchParams): Promise<ChangesResult> {
  const feed = await readChangeFeed(db, params);
  const changeRows = feed.data as PortedChangeRow[];
  const jobIds = [...new Set(changeRows.filter((row) => row.entityType === "job").map((row) => row.entityId))];
  const rightsRows = jobIds.length ? await db.query<{
    jobId: string; metadata_only: number; source_attribution_json: string | null;
  }>(`SELECT jobs.id AS jobId, ${POLICY_DERIVED_METADATA_ONLY_SQL} AS metadata_only,
       ${SOURCE_ATTRIBUTION_SQL} AS source_attribution_json
     FROM jobs WHERE jobs.id IN (${jobIds.map(() => "?").join(", ")})`, jobIds) : [];
  const rightsById = new Map(rightsRows.map((row) => [row.jobId, row]));
  const [countRow] = await db.query<{ total: number }>("SELECT COUNT(*) AS total FROM changes");
  const generatedAt = await readWatermark(db);
  return {
    // Keep the ported/history rows intact in D1; only the public projection
    // withholds change text for policy-derived metadata-only jobs.
    rows: changeRows.map((row) => {
      const rights = rightsById.get(row.entityId);
      return projectChangeRow(row, rights?.metadata_only === 1,
        projectedSourceAttribution(rights?.source_attribution_json));
    }),
    total: Number(countRow?.total ?? 0),
    nextCursor: feed.page.has_more ? feed.page.next_cursor : null,
    generatedAt,
  };
}
