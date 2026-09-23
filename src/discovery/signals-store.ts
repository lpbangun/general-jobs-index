// Persistence for leads and promotions: the `signals` and `promotions` tables
// only (VAL-MAN-008 — LCA/visa rows and every other lead land HERE and never in
// `jobs`; nothing in this module writes a job row).
//
// Inserts are `INSERT OR IGNORE` on the deterministic lead id, so re-collecting
// the same source row is a no-op replay rather than a duplicate lead.
import type { D1Driver, D1Statement } from "../db/d1-driver";
import type { DiscoveryLead } from "./types";
import type { Promotion } from "./promotions";

export type SignalRow = {
  id: string;
  source_id: string;
  source_kind: string;
  evidence_url: string;
  employer: string;
  domain: string;
  sector: string;
  role_function: string;
  summary: string;
  collected_at: string;
  payload_json: string;
};

export type SignalWriteResult = { inserted: number; skipped: number };

/**
 * Statements per driver batch. The remote driver inlines every statement into a
 * single `wrangler d1 execute --command` argv, and a few hundred signal rows
 * overflow the OS argument limit (`spawn E2BIG`) — so writes are chunked.
 */
export const SIGNAL_WRITE_CHUNK = 40;

async function writeChunks(driver: D1Driver, statements: readonly D1Statement[]) {
  let changes = 0;
  for (let index = 0; index < statements.length; index += SIGNAL_WRITE_CHUNK) {
    const results = await driver.batch(statements.slice(index, index + SIGNAL_WRITE_CHUNK));
    changes += results.reduce((total, result) => total + Number(result.changes ?? 0), 0);
  }
  return changes;
}

function summaryFor(lead: DiscoveryLead): string {
  const parts = [lead.title, lead.location].map((part) => (part ?? "").trim()).filter(Boolean);
  return parts.join(" — ").slice(0, 300);
}

/** Persist admitted leads as signals (idempotent on the deterministic lead id). */
export async function persistSignals(
  driver: D1Driver,
  leads: readonly DiscoveryLead[],
): Promise<SignalWriteResult> {
  if (leads.length === 0) return { inserted: 0, skipped: 0 };
  const statements: D1Statement[] = leads.map((lead) => ({
    sql: `INSERT OR IGNORE INTO signals
            (id, source_id, source_kind, evidence_url, employer, domain, sector,
             role_function, summary, collected_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      lead.lead_id,
      lead.source_id,
      lead.kind,
      lead.evidence_url,
      lead.employer,
      lead.domain,
      lead.sector || "",
      lead.role_function ?? "",
      summaryFor(lead),
      lead.collected_at,
      JSON.stringify({
        ...(lead.payload ?? {}),
        ...(lead.sector_hint ? { sector_hint: lead.sector_hint } : {}),
      }),
    ],
  }));
  const inserted = await writeChunks(driver, statements);
  return { inserted, skipped: statements.length - inserted };
}

export async function readSignals(
  driver: D1Driver,
  sourceId?: string,
): Promise<SignalRow[]> {
  if (sourceId) {
    return driver.query<SignalRow>(
      "SELECT * FROM signals WHERE source_id = ? ORDER BY collected_at, id",
      [sourceId],
    );
  }
  return driver.query<SignalRow>("SELECT * FROM signals ORDER BY source_id, collected_at, id");
}

/** Persist lead → board promotions (idempotent on the promotion id). */
export async function persistPromotions(
  driver: D1Driver,
  promotions: readonly Promotion[],
): Promise<number> {
  if (promotions.length === 0) return 0;
  const statements: D1Statement[] = promotions.map((promotion) => ({
    sql: `INSERT OR IGNORE INTO promotions
            (id, signal_id, board_id, employer, domain, provider, decision, decided_at, evidence_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      promotion.id,
      promotion.signal_id,
      promotion.board_id,
      promotion.employer,
      promotion.domain,
      promotion.provider,
      promotion.decision,
      promotion.decided_at,
      promotion.evidence_url,
    ],
  }));
  const results = await writeChunks(driver, statements);
  return results;
}

/**
 * Job rows fed by a lead's evidence URL. MUST be 0 (VAL-MAN-008): leads are
 * leads — a job row may never trace back to a signal's evidence URL.
 */
export async function countJobRowsFedBySignals(driver: D1Driver): Promise<number> {
  const rows = await driver.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM jobs WHERE evidence_url IN (SELECT evidence_url FROM signals)`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Signals whose source has no complete receipt (must be empty — VAL-MAN-002). */
export async function signalsFromUnclearedSources(
  driver: D1Driver,
  clearedSourceIds: readonly string[],
): Promise<{ source_id: string; n: number }[]> {
  const rows = await driver.query<{ source_id: string; n: number }>(
    "SELECT source_id, COUNT(*) AS n FROM signals GROUP BY source_id ORDER BY source_id",
  );
  const cleared = new Set(clearedSourceIds);
  return rows.filter((row) => !cleared.has(row.source_id));
}
