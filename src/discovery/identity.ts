// Employer-identity dedupe (decisions #34/#35, VAL-MAN-010/011/012).
//
// GROUPING (identity is employer identity — NEVER the host):
//   * pass 1 — every lead with the same non-empty normalized domain joins one
//     employer (apex vs `www.` vs redirect forms normalize to the same domain);
//   * pass 2 — within one exact normalized employer name, a lead that states NO
//     domain joins the group when the name group carries exactly one distinct
//     domain (that is how an LCA-class name-only lead joins its employer);
//     when a name group carries several distinct domains they stay separate —
//     distinct employers are never merged.
//
// The grouping is a partition defined by pairwise links only, so the result
// does not depend on arrival order (VAL-MAN-012 asserts byte-identical output
// under permutation).
//
// CONFLICTS (name spelling / domain form / sector) resolve by SOURCE
// PRECEDENCE — most recent `reviewed_at`, then lexicographic `source_id`, then
// `evidence_url`, then `lead_id` (see the precedence block in
// `manifest/schema.ts`). The entry's `discovery` block is a SEPARATE decision
// (#35): it carries the FIRST-CLEARED source's `kind` + `evidence_url`.
// Losing variants stay on the entry as `conflicts` provenance, and EVERY lead
// stays in `signals` — nothing is dropped (decision #35).
import { compareFirstCleared, compareSourcePrecedence } from "../../manifest/schema";
import type { DiscoveryLead, EmployerEntry, IdentityConflict, LeadSignalRef } from "./types";
import { normalizeEmployerName } from "./leads";
import type { SourceReceipt } from "./types";

export type DedupeResult = {
  entries: EmployerEntry[];
  /** Leads that collapsed into an existing entry (idempotence accounting). */
  collapsed: number;
};

type Ranked = { lead: DiscoveryLead; reviewedAt: string };

function rankLeads(leads: readonly DiscoveryLead[], sources: ReadonlyMap<string, SourceReceipt>) {
  const ranked: Ranked[] = leads.map((lead) => ({
    lead,
    reviewedAt: sources.get(lead.source_id)?.reviewed_at ?? "",
  }));
  ranked.sort((left, right) => {
    const bySource = compareSourcePrecedence(
      { source_id: left.lead.source_id, reviewed_at: left.reviewedAt },
      { source_id: right.lead.source_id, reviewed_at: right.reviewedAt },
    );
    if (bySource !== 0) return bySource;
    if (left.lead.evidence_url !== right.lead.evidence_url) {
      return left.lead.evidence_url < right.lead.evidence_url ? -1 : 1;
    }
    return left.lead.lead_id < right.lead.lead_id ? -1 : left.lead.lead_id > right.lead.lead_id ? 1 : 0;
  });
  return ranked;
}

/** Identity key of a deduped entry: `domain:<apex>` or `name:<normalized>`. */
export function identityKeyFor(lead: DiscoveryLead): string {
  return lead.domain ? `domain:${lead.domain}` : `name:${normalizeEmployerName(lead.employer)}`;
}

/** Connected components over the pairwise links described in the header. */
function groupLeads(leads: readonly DiscoveryLead[]): DiscoveryLead[][] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) && parent.get(root) !== root) root = parent.get(root) as string;
    return root;
  };
  const union = (left: string, right: string) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
  };
  for (const lead of leads) parent.set(lead.lead_id, lead.lead_id);

  // Pass 1 — same non-empty normalized domain.
  const byDomain = new Map<string, string>();
  for (const lead of leads) {
    if (!lead.domain) continue;
    const first = byDomain.get(lead.domain);
    if (first) union(first, lead.lead_id);
    else byDomain.set(lead.domain, lead.lead_id);
  }

  // Pass 2 — same exact normalized name, domain-less leads joining a single-domain group.
  const byName = new Map<string, DiscoveryLead[]>();
  for (const lead of leads) {
    const name = normalizeEmployerName(lead.employer);
    if (!name) continue;
    const bucket = byName.get(name);
    if (bucket) bucket.push(lead);
    else byName.set(name, [lead]);
  }
  for (const bucket of byName.values()) {
    if (bucket.length < 2) continue;
    const domains = [...new Set(bucket.filter((lead) => lead.domain).map((lead) => lead.domain))];
    if (domains.length <= 1) {
      const [first, ...rest] = bucket;
      for (const lead of rest) union(first.lead_id, lead.lead_id);
      continue;
    }
    // Several distinct domains under one name: only the domain-less leads merge.
    const domainless = bucket.filter((lead) => !lead.domain);
    if (domainless.length > 1) {
      const [first, ...rest] = domainless;
      for (const lead of rest) union(first.lead_id, lead.lead_id);
    }
  }

  const groups = new Map<string, DiscoveryLead[]>();
  for (const lead of leads) {
    const root = find(lead.lead_id);
    const bucket = groups.get(root);
    if (bucket) bucket.push(lead);
    else groups.set(root, [lead]);
  }
  return [...groups.values()];
}

function conflictsFor(field: IdentityConflict["field"], ranked: readonly Ranked[]): IdentityConflict[] {
  const valueOf = (lead: DiscoveryLead): string =>
    field === "employer" ? lead.employer : field === "domain" ? lead.domain : lead.sector;
  const winner = valueOf(ranked[0].lead);
  const losers: { value: string; source_id: string }[] = [];
  const seen = new Set([winner]);
  for (const { lead } of ranked.slice(1)) {
    const value = valueOf(lead);
    if (seen.has(value)) continue;
    seen.add(value);
    losers.push({ value, source_id: lead.source_id });
  }
  if (losers.length === 0) return [];
  return [{ field, winner, winner_source_id: ranked[0].lead.source_id, losers }];
}

/**
 * Collapse admitted leads into employer entries. Pure and idempotent: running it
 * on its own output's signals yields the same partition (VAL-MAN-010).
 */
export function dedupeLeads(
  leads: readonly DiscoveryLead[],
  sources: ReadonlyMap<string, SourceReceipt>,
): DedupeResult {
  const unique = new Map<string, DiscoveryLead>();
  for (const lead of leads) {
    if (!unique.has(lead.lead_id)) unique.set(lead.lead_id, lead);
  }
  const groups = groupLeads([...unique.values()]);
  const entries: EmployerEntry[] = [];
  let collapsed = 0;
  for (const group of groups) {
    const ranked = rankLeads(group, sources);
    const winner = ranked[0].lead;
    const firstCleared = [...ranked].sort((left, right) =>
      compareFirstCleared(
        { source_id: left.lead.source_id, reviewed_at: left.reviewedAt },
        { source_id: right.lead.source_id, reviewed_at: right.reviewedAt },
      ),
    )[0];
    const links = [...new Set(group.flatMap((lead) => lead.links))].sort();
    const signals: LeadSignalRef[] = ranked.map(({ lead, reviewedAt }) => ({
      lead_id: lead.lead_id,
      source_id: lead.source_id,
      kind: lead.kind,
      evidence_url: lead.evidence_url,
      collected_at: lead.collected_at,
      employer: lead.employer,
      domain: lead.domain,
      sector: lead.sector,
      reviewed_at: reviewedAt,
    }));
    entries.push({
      identity_key: identityKeyFor(winner),
      employer: winner.employer,
      domain: winner.domain,
      sector: winner.sector,
      identity_source_id: winner.source_id,
      primary_source_id: firstCleared.lead.source_id,
      discovery: { kind: firstCleared.lead.kind, evidence_url: firstCleared.lead.evidence_url },
      links,
      signal_count: signals.length,
      signals,
      conflicts: [
        ...conflictsFor("employer", ranked),
        ...conflictsFor("domain", ranked),
        ...conflictsFor("sector", ranked),
      ],
    });
    collapsed += group.length - 1;
  }
  entries.sort((left, right) =>
    left.identity_key < right.identity_key ? -1 : left.identity_key > right.identity_key ? 1 : 0,
  );
  return { entries, collapsed };
}
