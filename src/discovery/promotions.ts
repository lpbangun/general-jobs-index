// Lead → board promotions (VAL-MAN-009).
//
// A signal NEVER becomes a vacancy by itself. A promotion is a separate,
// reviewed act and it requires an EXACT canonical role-URL match: the lead must
// already carry the canonical posting URL among its links. Title/company
// similarity alone never promotes — which is precisely why LCA/visa leads
// (filing references, no posting links) stay leads forever.
import type { AtsProvider } from "../lib/provider-types";
import type { DiscoveryLead } from "./types";

export class PromotionRefusedError extends Error {
  readonly signalId: string;
  readonly reason: "no_exact_canonical_role_url" | "not_a_role_url" | "board_mismatch";

  constructor(signalId: string, reason: PromotionRefusedError["reason"], message: string) {
    super(message);
    this.name = "PromotionRefusedError";
    this.signalId = signalId;
    this.reason = reason;
  }
}

/**
 * Canonical form of a role URL: lowercased host, query/fragment dropped,
 * trailing slash removed. Two URLs are the same role only when this form is
 * identical (no fuzzy matching, no redirect guessing).
 */
export function canonicalRoleUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${path}`;
}

/** A role URL has a real posting path (at least two segments), not a board root. */
export function isRoleUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.pathname.split("/").filter(Boolean).length >= 2;
}

export type Promotion = {
  id: string;
  signal_id: string;
  board_id: string;
  employer: string;
  domain: string;
  provider: AtsProvider;
  decision: "approved" | "pending" | "retired";
  decided_at: string;
  evidence_url: string;
};

export type PromotionInput = {
  lead: DiscoveryLead;
  provider: AtsProvider;
  board_id: string;
  /** The canonical role URL the promoter claims this lead evidences. */
  canonical_url: string;
  decision: Promotion["decision"];
  decided_at: string;
};

/**
 * Promote a lead onto a resolved board — refused unless the lead's own links
 * carry the exact canonical role URL (VAL-MAN-009).
 */
export function promoteSignal(input: PromotionInput): Promotion {
  const target = canonicalRoleUrl(input.canonical_url);
  if (!target || !isRoleUrl(input.canonical_url)) {
    throw new PromotionRefusedError(
      input.lead.lead_id,
      "not_a_role_url",
      `Promotion refused for signal ${input.lead.lead_id}: "${input.canonical_url}" is not a canonical role URL (a posting path is required).`,
    );
  }
  const matches = input.lead.links.filter((link) => canonicalRoleUrl(link) === target);
  if (matches.length === 0) {
    throw new PromotionRefusedError(
      input.lead.lead_id,
      "no_exact_canonical_role_url",
      `Promotion refused for signal ${input.lead.lead_id} ("${input.lead.employer}"): none of its ${input.lead.links.length} links matches the canonical role URL ${target} exactly — title/company alone never promotes (VAL-MAN-009).`,
    );
  }
  return {
    id: `promo_${input.lead.lead_id.replace(/^lead_/, "")}_${input.board_id}`,
    signal_id: input.lead.lead_id,
    board_id: input.board_id,
    employer: input.lead.employer,
    domain: input.lead.domain,
    provider: input.provider,
    decision: input.decision,
    decided_at: input.decided_at,
    evidence_url: input.lead.evidence_url,
  };
}
