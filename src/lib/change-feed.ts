// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.
import type { ChangeEvent } from "./types";
import {
  ChangeFeedError,
  encodeChangeCursor,
  parseChangeFeedParams,
} from "./change-feed-contract";

export { ChangeFeedError, decodeChangeCursor, encodeChangeCursor, parseChangeFeedParams }
  from "./change-feed-contract";

/**
 * DB seam (closure decision #3). oh-shi read the Worker's `env.DB` binding
 * directly and bootstrapped with `ensureDatabase()`; here the caller passes the
 * driver (`src/db/d1-driver.ts`, architecture.md §4.2) and schema application is
 * the driver's migration responsibility. The driver contract used here is the
 * architectural one: `query(sql, params?) -> rows`.
 */
export type ChangeFeedDatabase = {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
};

export async function readChangeFeed(db: ChangeFeedDatabase, params: URLSearchParams) {
  const { limit, cursorValue, checkpoint } = parseChangeFeedParams(params);
  const [oldest] = await db.query<{ value: string | null }>(
    "SELECT MIN(occurred_at) AS value FROM changes"
  );
  if (cursorValue && checkpoint && oldest?.value && checkpoint.occurredAt < oldest.value) {
    throw new ChangeFeedError(
      "This checkpoint predates the retained change history. Run a fresh jobs query and restart from its generated_at.",
      410,
      "checkpoint_expired"
    );
  }
  const columns = `id, entity_type as entityType, entity_id as entityId,
    change_type as changeType, title, description, occurred_at as occurredAt,
    source_url as sourceUrl`;
  const rows = checkpoint
    ? await db.query<ChangeEvent>(
        `SELECT ${columns} FROM changes
        WHERE occurred_at > ? OR (occurred_at = ? AND id > ?)
        ORDER BY occurred_at ASC, id ASC LIMIT ?`,
        [checkpoint.occurredAt, checkpoint.occurredAt, checkpoint.id, limit + 1]
      )
    : await db.query<ChangeEvent>(
        `SELECT ${columns} FROM changes
        ORDER BY occurred_at ASC, id ASC LIMIT ?`,
        [limit + 1]
      );
  const hasMore = rows.length > limit;
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  const highWater = last
    ? { occurredAt: last.occurredAt, id: last.id }
    : checkpoint || { occurredAt: new Date().toISOString(), id: "" };
  return {
    data,
    page: {
      limit,
      returned: data.length,
      has_more: hasMore,
      next_cursor: encodeChangeCursor(highWater),
    },
  };
}
