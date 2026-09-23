// Discovery-SOURCE permission receipts (decision #31) — the gate that stands in
// front of every fetch.
//
// "Publicly reachable" is NOT "cleared" (VAL-MAN-002): a source only yields
// leads when a reviewer recorded a COMPLETE receipt in `manifest/sources.json`
// with `access_mode: public_page`, and the receipt's `reviewed_at` is not later
// than the lead's collection time (no retroactive clearing, VAL-MAN-004).
//
//   * `awaiting_permission` — reported, never fetched, contributes no leads.
//   * `manual_import`       — never auto-fetched (there is no import endpoint,
//                             decision #37); the gate is the whole assertion.
//
// A re-review (decision #32) mutates `reviewed_at`/`reviewed_by`/`access_mode`
// and appends the previous revision to `review_history`; when the terms no
// longer permit access the affected entries retire WITH a written receipt
// (`manifest/receipts/retire-<board_id>-<YYYYMMDD>.md`) — never silently.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ACCESS_MODES,
  DISCOVERY_KINDS,
  RECEIPT_FIELDS,
  isAccessMode,
  isDiscoveryKind,
} from "../../manifest/schema";
import type {
  AccessMode,
  CollectionGateVerdict,
  DiscoveryKind,
  SourceReceipt,
  SourceReviewRevision,
} from "./types";

export class SourceReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceReceiptError";
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Fields a receipt still misses (empty/blank/out-of-enum ⇒ missing). */
export function sourceReceiptGaps(receipt: Partial<SourceReceipt>): string[] {
  const gaps: string[] = [];
  if (!text(receipt.robots_url)) gaps.push("robots_url");
  if (!text(receipt.terms_url)) gaps.push("terms_url");
  if (!isAccessMode(receipt.access_mode)) gaps.push("access_mode");
  if (!text(receipt.reviewed_by)) gaps.push("reviewed_by");
  if (!text(receipt.reviewed_at)) gaps.push("reviewed_at");
  return gaps;
}

export function isCompleteSourceReceipt(receipt: Partial<SourceReceipt>): boolean {
  return (
    text(receipt.source_id) !== "" &&
    isDiscoveryKind(receipt.kind) &&
    text(receipt.url) !== "" &&
    sourceReceiptGaps(receipt).length === 0
  );
}

/**
 * THE collection gate (VAL-MAN-001/002/003). Only `public_page` sources with a
 * complete receipt are collectable; everything else is reported and skipped.
 */
export function collectionGate(receipt: SourceReceipt): CollectionGateVerdict {
  const gaps = sourceReceiptGaps(receipt);
  if (gaps.length > 0) {
    return {
      collect: false,
      reason: "incomplete_receipt",
      detail: `receipt for "${receipt.source_id}" is missing ${gaps.join(", ")} — uncleared sources contribute no leads`,
    };
  }
  if (receipt.access_mode === "awaiting_permission") {
    return {
      collect: false,
      reason: "awaiting_permission",
      detail: `"${receipt.source_id}" is awaiting permission — reported only, never fetched`,
    };
  }
  if (receipt.access_mode === "manual_import") {
    return {
      collect: false,
      reason: "manual_import",
      detail: `"${receipt.source_id}" is manual_import — never auto-fetched`,
    };
  }
  return {
    collect: true,
    reason: "public_page",
    detail: `"${receipt.source_id}" is cleared for collection (public_page)`,
  };
}

/** Parse one receipt, refusing malformed records loudly (never a silent skip). */
export function parseSourceReceipt(raw: unknown, index: number): SourceReceipt {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SourceReceiptError(`Source receipt ${index} must be a JSON object.`);
  }
  const record = raw as Record<string, unknown>;
  const sourceId = text(record.source_id);
  if (!sourceId) throw new SourceReceiptError(`Source receipt ${index} is missing "source_id".`);
  if (!isDiscoveryKind(record.kind)) {
    throw new SourceReceiptError(
      `Source receipt "${sourceId}" has an unknown kind "${String(record.kind)}" (expected ${DISCOVERY_KINDS.join(" | ")}).`,
    );
  }
  if (!text(record.url)) {
    throw new SourceReceiptError(`Source receipt "${sourceId}" is missing "url".`);
  }
  const accessMode = record.access_mode;
  if (accessMode !== undefined && accessMode !== null && !isAccessMode(accessMode)) {
    throw new SourceReceiptError(
      `Source receipt "${sourceId}" has an unknown access_mode "${String(accessMode)}" (expected ${ACCESS_MODES.join(" | ")}).`,
    );
  }
  const reviewHistory = Array.isArray(record.review_history)
    ? (record.review_history as SourceReviewRevision[])
    : undefined;
  return {
    source_id: sourceId,
    kind: record.kind,
    url: text(record.url),
    robots_url: text(record.robots_url) || null,
    terms_url: text(record.terms_url) || null,
    access_mode: isAccessMode(accessMode) ? accessMode : null,
    reviewed_by: text(record.reviewed_by) || null,
    reviewed_at: text(record.reviewed_at) || null,
    ...(Array.isArray(record.sectors)
      ? { sectors: (record.sectors as unknown[]).map((sector) => String(sector)) }
      : {}),
    ...(text(record.notes) ? { notes: text(record.notes) } : {}),
    ...(reviewHistory ? { review_history: reviewHistory } : {}),
  };
}

export function parseSourceReceipts(raw: unknown): SourceReceipt[] {
  if (!Array.isArray(raw)) {
    throw new SourceReceiptError("manifest/sources.json must be a JSON array of receipts.");
  }
  const receipts = raw.map((entry, index) => parseSourceReceipt(entry, index));
  const seen = new Set<string>();
  for (const receipt of receipts) {
    if (seen.has(receipt.source_id)) {
      throw new SourceReceiptError(`Duplicate source_id "${receipt.source_id}" in the receipts.`);
    }
    seen.add(receipt.source_id);
  }
  return receipts;
}

export function loadSourceReceipts(path: string): SourceReceipt[] {
  return parseSourceReceipts(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

export function writeSourceReceipts(path: string, receipts: readonly SourceReceipt[]): void {
  writeFileSync(path, `${JSON.stringify(receipts, null, 2)}\n`);
}

export function indexSourceReceipts(
  receipts: readonly SourceReceipt[],
): Map<string, SourceReceipt> {
  return new Map(receipts.map((receipt) => [receipt.source_id, receipt]));
}

/** The receipt fields a reviewer must fill in (asserted non-null by VAL-MAN-001). */
export const REQUIRED_RECEIPT_FIELDS = RECEIPT_FIELDS;

export type RereviewInput = {
  reviewed_by: string;
  reviewed_at: string;
  access_mode: AccessMode;
  note?: string;
};

export type RereviewResult = {
  receipts: SourceReceipt[];
  receipt: SourceReceipt;
  /** True when the new access_mode no longer permits collection. */
  collectionStopped: boolean;
  /** The revision that was replaced (kept in `review_history`). */
  previous: SourceReviewRevision;
};

/**
 * Re-review one source (decision #32, VAL-MAN-005). The previous review is
 * preserved in `review_history`; `reviewed_at`/`reviewed_by`/`access_mode`
 * always move to the new revision. When the new mode is no longer
 * `public_page`, `collectionStopped` is true and every affected entry must
 * retire with a written receipt (`writeRetirementReceipt`).
 */
export function rereviewSource(
  receipts: readonly SourceReceipt[],
  sourceId: string,
  input: RereviewInput,
): RereviewResult {
  const index = receipts.findIndex((receipt) => receipt.source_id === sourceId);
  if (index < 0) throw new SourceReceiptError(`Unknown source "${sourceId}" — cannot re-review.`);
  const receipt = receipts[index];
  if (!receipt.reviewed_by || !receipt.reviewed_at || !receipt.access_mode) {
    throw new SourceReceiptError(
      `Source "${sourceId}" has no prior review to revise (incomplete receipt).`,
    );
  }
  if (!isAccessMode(input.access_mode)) {
    throw new SourceReceiptError(
      `Re-review of "${sourceId}" carries an unknown access_mode "${String(input.access_mode)}".`,
    );
  }
  if (!input.reviewed_by.trim() || !input.reviewed_at.trim()) {
    throw new SourceReceiptError(`Re-review of "${sourceId}" needs reviewed_by and reviewed_at.`);
  }
  const previous: SourceReviewRevision = {
    reviewed_by: receipt.reviewed_by,
    reviewed_at: receipt.reviewed_at,
    access_mode: receipt.access_mode,
    ...(receipt.notes ? { note: receipt.notes } : {}),
  };
  const revised: SourceReceipt = {
    ...receipt,
    access_mode: input.access_mode,
    reviewed_by: input.reviewed_by.trim(),
    reviewed_at: input.reviewed_at.trim(),
    review_history: [...(receipt.review_history ?? []), previous],
    ...(input.note ? { notes: input.note } : {}),
  };
  const next = [...receipts];
  next[index] = revised;
  return {
    receipts: next,
    receipt: revised,
    collectionStopped: input.access_mode !== "public_page",
    previous,
  };
}

/** `retire-<board_id>-<YYYYMMDD>.md` (decision #33). */
export function retirementReceiptPath(dir: string, boardId: string, date: string): string {
  const stamp = date.slice(0, 10).replaceAll("-", "");
  return join(dir, `retire-${boardId}-${stamp}.md`);
}

export type RetirementReceiptInput = {
  board_id: string;
  employer: string;
  source_id: string;
  reviewer: string;
  /** ISO timestamp of the decision. */
  decided_at: string;
  reason: string;
  /** The terms/robots evidence that flipped the access mode. */
  evidence_url: string;
};

/**
 * Write the written retirement receipt an access flip requires (decision #33,
 * VAL-MAN-005/028). Retirement is never silent: the entry stays in the manifest
 * and this receipt records who, when, why, and on what evidence.
 */
export function writeRetirementReceipt(dir: string, input: RetirementReceiptInput): string {
  const path = retirementReceiptPath(dir, input.board_id, input.decided_at);
  mkdirSync(dirname(path), { recursive: true });
  const body = [
    `# Retirement receipt — ${input.employer}`,
    "",
    `- board_id: ${input.board_id}`,
    `- source_id: ${input.source_id}`,
    `- decision: retired`,
    `- decided_at: ${input.decided_at}`,
    `- reviewer: ${input.reviewer}`,
    `- evidence_url: ${input.evidence_url}`,
    "",
    "## Reason",
    "",
    input.reason,
    "",
    "## Rule",
    "",
    "Access mode no longer permits collection (decision #32). The manifest entry",
    "STAYS in the manifest with `review_status: retired` (decision #28) — it is",
    "never silently absent — and it stops being ingested (approved-only rule).",
    "",
  ].join("\n");
  writeFileSync(path, body);
  return path;
}
