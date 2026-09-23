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
  return statements.length;
}
