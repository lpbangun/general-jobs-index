// Real-data promotion leg: promotes M2 lead signals onto their approved boards.
//
// The rows are written BY THE PROMOTION PATH (`promoteSignal` +
// `persistSignals`/`persistPromotions`) — never seeded by hand. The gate is the
// ported one (VAL-MAN-009): a promotion is refused unless the lead's own links
// carry the exact canonical role URL of the posting it claims to evidence.
// Title/employer similarity alone never promotes, so a lead with no role URL in
// its links stays a lead and its refusal is recorded, never hidden.
//
//   pnpm exec tsx scripts/promote-leads.ts                 # dry run (no DB writes)
//   pnpm exec tsx scripts/promote-leads.ts --apply --remote # write to the live D1
//
// Inputs: manifest/boards.json (the approved cohort) + the real collected leads
// (reports/discovery/leads.json, the M2 discovery artifact). Board matching uses
// the repository's own `detectAtsCandidatesFromLinks`, so the mapping is the
// same one board resolution used. Writes are idempotent (deterministic promotion
// ids + INSERT OR IGNORE), so a re-run is a no-op replay.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { detectAtsCandidatesFromLinks } from "../src/lib/ats-adapters";
import {
  isRoleUrl,
  promoteSignal,
  PromotionRefusedError,
  type Promotion,
} from "../src/discovery/promotions";
import { persistPromotions, persistSignals } from "../src/discovery/signals-store";
import { WranglerRemoteDriver } from "../src/db/d1-driver";
import type { AtsProvider } from "../src/lib/provider-types";
import type { DiscoveryLead } from "../src/discovery/types";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const USAGE = `promote-leads — promote lead signals onto their approved boards

  --leads <path>       Collected leads (default reports/discovery/leads.json).
  --manifest <path>    Board registry (default manifest/boards.json).
  --out <path>         Evidence artifact (default reports/cycle-1/promotions.json).
  --decided-at <iso>   Promotion timestamp (default: now).
  --local              Write to wrangler's LOCAL D1.
  --remote             Write to the live D1 database (the real leg).
  --database <name>    D1 database name (default general-jobs-index).
  --apply              Actually write (default: dry run, no DB writes).
  --help               Print this message.`;

export type PromoteCliOptions = {
  leadsPath: string;
  manifestPath: string;
  outPath: string;
  decidedAt: string | null;
  mode: "local" | "remote";
  database: string;
  apply: boolean;
  help: boolean;
};

export function parsePromoteArgs(argv: string[]): PromoteCliOptions {
  const options: PromoteCliOptions = {
    leadsPath: resolve(REPO, "reports/discovery/leads.json"),
    manifestPath: resolve(REPO, "manifest/boards.json"),
    outPath: resolve(REPO, "reports/cycle-1/promotions.json"),
    decidedAt: null,
    mode: "remote",
    database: "general-jobs-index",
    apply: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}.`);
      index += 1;
      return next;
    };
    if (flag === "--") continue;
    else if (flag === "--leads") options.leadsPath = value();
    else if (flag === "--manifest") options.manifestPath = value();
    else if (flag === "--out") options.outPath = value();
    else if (flag === "--decided-at") options.decidedAt = value();
    else if (flag === "--local") options.mode = "local";
    else if (flag === "--remote") options.mode = "remote";
    else if (flag === "--database") options.database = value();
    else if (flag === "--apply") options.apply = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown option ${flag}.`);
  }
  return options;
}

type ApprovedBoard = {
  employer: string;
  domain: string;
  provider: AtsProvider;
  board_id: string;
  review_status: string;
};

type Refusal = {
  board_id: string;
  provider: string;
  employer: string;
  reason: "no_lead_signal" | "no_exact_canonical_role_url";
  lead_hits: number;
  lead_ids: string[];
};

/** Leads whose links detect to exactly this board (the resolution identity). */
function leadsForBoard(leads: readonly DiscoveryLead[], board: ApprovedBoard): DiscoveryLead[] {
  const wanted = board.board_id.toLowerCase();
  return leads.filter((lead) =>
    (lead.links ?? []).some((link) =>
      detectAtsCandidatesFromLinks([link]).some(
        (candidate) =>
          candidate.provider === board.provider && candidate.boardId.toLowerCase() === wanted,
      ),
    ),
  );
}

/** Role URLs among a lead's links that detect to the board (promotion material). */
function roleLinksForBoard(lead: DiscoveryLead, board: ApprovedBoard): string[] {
  const wanted = board.board_id.toLowerCase();
  return (lead.links ?? []).filter(
    (link) =>
      isRoleUrl(link) &&
      detectAtsCandidatesFromLinks([link]).some(
        (candidate) =>
          candidate.provider === board.provider && candidate.boardId.toLowerCase() === wanted,
      ),
  );
}

export type PromotionPlan = {
  promotions: Promotion[];
  promotedLeads: DiscoveryLead[];
  refusals: Refusal[];
};

/**
 * Build the promotion plan for the approved cohort: every board whose lead
 * signal carries an exact canonical role URL promotes; every other board is
 * either a refusal (lead exists, no role URL) or has no lead signal at all.
 * Deterministic order (board_id, then lead_id, then URL) — a re-run plans the
 * same rows.
 */
export function planPromotions(
  boards: readonly ApprovedBoard[],
  leads: readonly DiscoveryLead[],
  decidedAt: string,
): PromotionPlan {
  const promotions: Promotion[] = [];
  const promotedLeads = new Map<string, DiscoveryLead>();
  const refusals: Refusal[] = [];
  const ordered = [...boards].sort((left, right) => left.board_id.localeCompare(right.board_id));
  for (const board of ordered) {
    const hits = leadsForBoard(leads, board).sort((left, right) =>
      left.lead_id.localeCompare(right.lead_id),
    );
    const candidates = hits
      .flatMap((lead) =>
        roleLinksForBoard(lead, board)
          .sort()
          .map((url) => ({ lead, url })),
      )
      .sort((left, right) =>
        `${left.lead.lead_id}\u0000${left.url}`.localeCompare(
          `${right.lead.lead_id}\u0000${right.url}`,
        ),
      );
    if (!candidates.length) {
      refusals.push({
        board_id: board.board_id,
        provider: board.provider,
        employer: board.employer,
        reason: hits.length ? "no_exact_canonical_role_url" : "no_lead_signal",
        lead_hits: hits.length,
        lead_ids: hits.map((lead) => lead.lead_id),
      });
      continue;
    }
    const chosen = candidates[0];
    try {
      // The gate itself decides: exact canonical role-URL match or refusal.
      const promotion = promoteSignal({
        lead: chosen.lead,
        provider: board.provider,
        board_id: board.board_id,
        canonical_url: chosen.url,
        decision: "approved",
        decided_at: decidedAt,
      });
      promotions.push(promotion);
      promotedLeads.set(chosen.lead.lead_id, chosen.lead);
    } catch (error) {
      if (error instanceof PromotionRefusedError) {
        refusals.push({
          board_id: board.board_id,
          provider: board.provider,
          employer: board.employer,
          reason: "no_exact_canonical_role_url",
          lead_hits: hits.length,
          lead_ids: hits.map((lead) => lead.lead_id),
        });
        continue;
      }
      throw error;
    }
  }
  return { promotions, promotedLeads: [...promotedLeads.values()], refusals };
}

async function main(argv: string[]): Promise<number> {
  const options = parsePromoteArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const manifest = JSON.parse(readFileSync(options.manifestPath, "utf8")) as ApprovedBoard[];
  const boards = manifest.filter((entry) => entry.review_status === "approved");
  const leadFile = JSON.parse(readFileSync(options.leadsPath, "utf8")) as { leads: DiscoveryLead[] };
  const decidedAt = options.decidedAt ?? new Date().toISOString();
  const plan = planPromotions(boards, leadFile.leads, decidedAt);

  let written: { signals: number; promotions: number } | null = null;
  let promotionsInDatabase: number | null = null;
  if (options.apply) {
    const driver = new WranglerRemoteDriver({ database: options.database, mode: options.mode });
    const signals = await persistSignals(driver, plan.promotedLeads);
    const promotionChanges = await persistPromotions(driver, plan.promotions);
    const rows = await driver.query<{ n: number }>("SELECT COUNT(*) AS n FROM promotions");
    promotionsInDatabase = Number(rows[0]?.n ?? 0);
    written = { signals: signals.inserted, promotions: promotionChanges };
  }

  const artifact = {
    generated_at: decidedAt,
    target: options.apply ? options.mode : "dry-run",
    manifest_path: options.manifestPath,
    leads_path: options.leadsPath,
    approved_boards: boards.length,
    promoted_boards: plan.promotions.length,
    refused_boards: plan.refusals.length,
    leads_persisted: plan.promotedLeads.length,
    written,
    promotions_in_database: promotionsInDatabase,
    promotions: plan.promotions,
    refusals: plan.refusals,
  };
  mkdirSync(dirname(options.outPath), { recursive: true });
  writeFileSync(options.outPath, `${JSON.stringify(artifact, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify(
      {
        target: artifact.target,
        approved_boards: artifact.approved_boards,
        promoted_boards: artifact.promoted_boards,
        refused_boards: artifact.refused_boards,
        written: artifact.written,
        promotions_in_database: artifact.promotions_in_database,
        out: options.outPath,
      },
      null,
      2,
    )}\n`,
  );
  return 0;
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`promote-leads failed: ${String(error)}\n`);
      process.exit(1);
    },
  );
}
