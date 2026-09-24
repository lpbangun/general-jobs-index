// Node-side schema application (tests + the ingest runner). NOT import-safe for
// the Worker bundle: it reads `schema.sql` from disk. The Worker only ever reads
// rows — it never applies schema.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { D1Driver } from "./d1-driver";

/** Absolute path of the canonical DDL file. */
export const SCHEMA_SQL_PATH = fileURLToPath(new URL("./schema.sql", import.meta.url));

let cachedSql: string | null = null;

/** Read the canonical DDL (cached after the first read). */
export function readSchemaSql(path: string = SCHEMA_SQL_PATH): string {
  if (path !== SCHEMA_SQL_PATH) return readFileSync(path, "utf8");
  cachedSql ??= readFileSync(SCHEMA_SQL_PATH, "utf8");
  return cachedSql;
}

/**
 * Split a DDL script into executable statements.
 *
 * Semicolons inside string literals, line comments and compound statements
 * (a `CREATE TRIGGER … BEGIN … END;` body) do not terminate a statement — a
 * naive `split(";")` would tear trigger bodies apart, which is exactly why the
 * driver seam applies the DDL statement by statement.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inCompound = false;
  let inLineComment = false;
  let quoteEnd: string | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];
    if (quoteEnd) {
      current += char;
      if (char === quoteEnd) {
        if (next === quoteEnd) {
          current += next;
          index += 1;
        } else {
          quoteEnd = null;
        }
      }
      continue;
    }
    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        current += char;
      }
      continue;
    }
    if (char === "-" && next === "-") {
      inLineComment = true;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quoteEnd = char;
      current += char;
      continue;
    }
    current += char;
    if (/create\s+(?:temp\s+)?trigger/i.test(current)) inCompound = true;
    if (char === ";") {
      if (inCompound && !/end\s*;$/i.test(current.trimEnd())) continue;
      inCompound = false;
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = "";
    }
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/** Statements of the canonical DDL (cached). */
export function schemaStatements(sql?: string): string[] {
  return splitSqlStatements(sql ?? readSchemaSql());
}

/** Statements per `batch()` call: D1 caps bound parameters per statement and batches in chunks. */
const SCHEMA_BATCH_SIZE = 25;

/**
 * The `board_sources` rebuild (M2 cohort curation, decision #45 + VAL-READ-026).
 *
 * Before the cohort feature the registry only ever held APPROVED boards, so
 * `board_id` was declared `NOT NULL DEFAULT ''`. Every manifest entry is now
 * registered — a `pending` entry carries NO committed resolution, so its
 * `board_id` is NULL (exactly like the manifest), and NULLs are ignored by
 * `COUNT(DISTINCT board_id)` (the "distinct DB boards" metric stays the count of
 * committed boards).
 *
 * `CREATE TABLE IF NOT EXISTS` cannot relax a constraint on an existing table,
 * so an older table is rebuilt ONCE: rows preserved verbatim, indexes recreated.
 * Idempotent — the rebuilt definition no longer matches the old shape.
 */
async function migrateBoardSources(driver: D1Driver): Promise<boolean> {
  const [row] = await driver.query<{ sql: string | null }>(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='board_sources'",
  );
  const ddl = row?.sql ?? null;
  if (!ddl || !/board_id\s+TEXT\s+NOT\s+NULL/i.test(ddl)) return false;
  await driver.batch([
    {
      sql: `CREATE TABLE board_sources_migrated (
        id TEXT PRIMARY KEY,
        board_id TEXT,
        provider TEXT NOT NULL DEFAULT '',
        employer TEXT NOT NULL DEFAULT '',
        domain TEXT NOT NULL DEFAULT '',
        careers_url TEXT NOT NULL DEFAULT '',
        sector TEXT NOT NULL DEFAULT 'Other',
        review_status TEXT NOT NULL DEFAULT 'approved' CHECK (
          review_status IN ('approved', 'pending', 'retired')
        ),
        enabled INTEGER NOT NULL DEFAULT 1,
        discovery_status TEXT NOT NULL DEFAULT 'active',
        first_discovered_at TEXT NOT NULL DEFAULT '',
        last_attempted_at TEXT,
        last_successful_at TEXT,
        last_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        review_notes TEXT NOT NULL DEFAULT '',
        quarantine_snapshot_id TEXT,
        quarantine_application_id TEXT
      )`,
    },
    {
      sql: `INSERT INTO board_sources_migrated (
        id, board_id, provider, employer, domain, careers_url, sector,
        review_status, enabled, discovery_status, first_discovered_at,
        last_attempted_at, last_successful_at, last_error, consecutive_failures,
        review_notes, quarantine_snapshot_id, quarantine_application_id
      ) SELECT
        id, NULLIF(board_id, ''), provider, employer, domain, careers_url, sector,
        review_status, enabled, discovery_status, first_discovered_at,
        last_attempted_at, last_successful_at, last_error, consecutive_failures,
        review_notes, quarantine_snapshot_id, quarantine_application_id
      FROM board_sources`,
    },
    { sql: "DROP TABLE board_sources" },
    { sql: "ALTER TABLE board_sources_migrated RENAME TO board_sources" },
    {
      sql: "CREATE UNIQUE INDEX IF NOT EXISTS board_sources_identity_idx ON board_sources(provider, board_id)",
    },
    {
      sql: "CREATE INDEX IF NOT EXISTS board_sources_review_idx ON board_sources(review_status)",
    },
  ]);
  return true;
}

/**
 * Apply the canonical schema. Every statement is IF-NOT-EXISTS, so applying it
 * again is a no-op (idempotent re-apply is a frozen check). Returns the number of
 * statements applied.
 */
export async function applySchema(driver: D1Driver, sql?: string): Promise<number> {
  const statements = schemaStatements(sql);
  for (let index = 0; index < statements.length; index += SCHEMA_BATCH_SIZE) {
    const chunk = statements.slice(index, index + SCHEMA_BATCH_SIZE);
    await driver.batch(chunk.map((statement) => ({ sql: statement })));
  }
  await migrateBoardSources(driver);
  return statements.length;
}
