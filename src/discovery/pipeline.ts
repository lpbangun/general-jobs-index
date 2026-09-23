// The discovery cycle: receipts → gate → collect → admit → dedupe.
//
// Order is load-bearing. The gate runs BEFORE any fetch, so a source whose
// `access_mode` is `awaiting_permission`/`manual_import` (or whose receipt is
// incomplete) is reported and skipped without a single request — the pipeline
// never touches it (VAL-MAN-003). Leads are admitted only with hiring evidence
// (VAL-MAN-006/007) and deduped into employer entries (VAL-MAN-010/011/012).
//
// One source's failure is isolated: the cycle records the error on that source
// and keeps going (the remaining cleared sources still produce leads).
import { collectionGate } from "./sources";
import { admitLeads } from "./leads";
import { dedupeLeads } from "./identity";
import {
  BUILT_IN_COLLECTORS,
  type DiscoveryTransport,
  type SourceCollector,
} from "./collectors";
import type {
  DiscoveryCycleResult,
  DiscoveryLead,
  LeadRejection,
  SourceCycleOutcome,
  SourceReceipt,
} from "./types";

export type DiscoveryCycleOptions = {
  receipts: readonly SourceReceipt[];
  transport: DiscoveryTransport;
  /** Cycle timestamp stamped on every lead without its own `collected_at`. */
  collectedAt: string;
  /** Override/extend the built-in collectors (fixture tests inject these). */
  collectors?: Record<string, SourceCollector>;
  /** Restrict the cycle to these source_ids (default: every receipt). */
  only?: readonly string[];
};

export async function runDiscoveryCycle(
  options: DiscoveryCycleOptions,
): Promise<DiscoveryCycleResult> {
  const index = new Map(options.receipts.map((receipt) => [receipt.source_id, receipt]));
  const collectors = { ...BUILT_IN_COLLECTORS, ...(options.collectors ?? {}) };
  const only = options.only ? new Set(options.only) : null;
  const ordered = [...options.receipts].sort((left, right) =>
    left.source_id < right.source_id ? -1 : left.source_id > right.source_id ? 1 : 0,
  );

  const outcomes: SourceCycleOutcome[] = [];
  const leads: DiscoveryLead[] = [];
  const rejected: LeadRejection[] = [];

  for (const receipt of ordered) {
    if (only && !only.has(receipt.source_id)) continue;
    const gate = collectionGate(receipt);
    if (!gate.collect) {
      outcomes.push({
        source_id: receipt.source_id,
        kind: receipt.kind,
        access_mode: receipt.access_mode,
        gate: "skip",
        gate_reason: gate.reason,
        fetched: false,
        leads_admitted: 0,
        leads_rejected: 0,
        notes: gate.detail,
      });
      continue;
    }
    const collector = collectors[receipt.source_id];
    if (!collector) {
      outcomes.push({
        source_id: receipt.source_id,
        kind: receipt.kind,
        access_mode: receipt.access_mode,
        gate: "skip",
        gate_reason: gate.reason,
        fetched: false,
        leads_admitted: 0,
        leads_rejected: 0,
        notes: `no collector is wired for cleared source "${receipt.source_id}" — nothing fetched`,
      });
      continue;
    }
    const before = options.transport.requests.length;
    let candidates: Awaited<ReturnType<SourceCollector>> = [];
    let error: string | undefined;
    try {
      candidates = await collector(receipt, options.transport, {
        collectedAt: options.collectedAt,
      });
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const fetched = options.transport.requests.length > before;
    const admitted = admitLeads(candidates, index, { collectedAt: options.collectedAt });
    leads.push(...admitted.leads);
    rejected.push(...admitted.rejected);
    outcomes.push({
      source_id: receipt.source_id,
      kind: receipt.kind,
      access_mode: receipt.access_mode,
      gate: "collect",
      gate_reason: gate.reason,
      fetched,
      leads_admitted: admitted.leads.length,
      leads_rejected: admitted.rejected.length,
      notes: error
        ? `collector failed: ${error}`
        : `${admitted.leads.length} lead(s) admitted from ${candidates.length} source row(s)`,
      ...(error ? { error } : {}),
    });
  }

  const { entries } = dedupeLeads(leads, index);
  return {
    collected_at: options.collectedAt,
    outcomes,
    leads,
    rejected,
    entries,
    fetches: [...options.transport.requests],
  };
}

/** Sector coverage of the receipt portfolio (the 7-sector requirement). */
export function sourceSectorCoverage(
  receipts: readonly SourceReceipt[],
): Record<string, string[]> {
  const coverage: Record<string, string[]> = {};
  for (const receipt of receipts) {
    for (const sector of receipt.sectors ?? []) {
      const bucket = coverage[sector];
      if (bucket) bucket.push(receipt.source_id);
      else coverage[sector] = [receipt.source_id];
    }
  }
  for (const sector of Object.keys(coverage)) coverage[sector].sort();
  return coverage;
}
