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
  type SourceCollectorResult,
} from "./collectors";
import type {
  DiscoveryCycleResult,
  DiscoveryLead,
  LeadCandidate,
  LeadRejection,
  SourceCycleOutcome,
  SourceReceipt,
  WikidataEmployerEvidence,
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
  let leads: DiscoveryLead[] = [];
  const rejected: LeadRejection[] = [];
  const supportingEvidence: WikidataEmployerEvidence[] = [];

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
    let collected: LeadCandidate[] | SourceCollectorResult = [];
    let error: string | undefined;
    try {
      collected = await collector(receipt, options.transport, {
        collectedAt: options.collectedAt,
      });
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const candidates = Array.isArray(collected) ? collected : (collected as SourceCollectorResult).leads;
    if (!Array.isArray(collected)) supportingEvidence.push(...((collected as SourceCollectorResult).supportingEvidence ?? []));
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
        : supportingEvidence.some((evidence) => evidence.source_id === receipt.source_id)
          ? `${supportingEvidence.filter((evidence) => evidence.source_id === receipt.source_id).length} directory record(s) collected as supporting evidence only; no standalone leads admitted`
          : `${admitted.leads.length} lead(s) admitted from ${candidates.length} source row(s)`,
      ...(error ? { error } : {}),
    });
  }

  const matchedEvidence = supportingEvidence.map((evidence) => {
    let matchedLeads = 0;
    leads = leads.map((lead) => {
      if (lead.domain !== evidence.domain) return lead;
      matchedLeads += 1;
      return {
        ...lead,
        payload: {
          ...(lead.payload ?? {}),
          wikidata_employer_support: {
            source_id: evidence.source_id,
            qid: evidence.qid,
            entity_url: evidence.entity_url,
            official_website: evidence.official_website,
            exact_domain_match: true,
            ...(evidence.industry_labels?.length ? { industry_labels: evidence.industry_labels } : {}),
            ...(evidence.country_qid ? { country_qid: evidence.country_qid } : {}),
          },
        },
      };
    });
    return { ...evidence, matched_leads: matchedLeads };
  });
  const { entries } = dedupeLeads(leads, index);
  return {
    collected_at: options.collectedAt,
    outcomes,
    leads,
    rejected,
    entries,
    fetches: [...options.transport.requests],
    ...(matchedEvidence.length ? { supporting_evidence: matchedEvidence } : {}),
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
