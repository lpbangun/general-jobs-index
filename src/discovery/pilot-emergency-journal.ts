import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DiscoveryPilotEnvelope } from "./pilot";

export type OrdinaryAdmission = { recordResult(bytes: number): boolean; finish(): void };
export type EmergencyAdmissionTickets = {
  claim(statements: number): void;
  chargeOrdinary?(calls: number, commandBytes: number): OrdinaryAdmission;
  issuanceUsage?(): { calls: number; commandBytes: number; resultBytes: number };
};
type OrdinaryIssuance = { format: "gji.pilot.ordinary-issuance.v1"; calls: number;
  commandBytes: number; resultBytes: number; resultExhausted: boolean };

/**
 * Authoritative same-host issuance fence for the supported pilot/operator seam.
 * D1 cannot account for infinitely many rejected budget UPDATEs. Each write to
 * enforce emergency admission must first burn a durable, non-reusable ticket.
 * Tickets are never deleted/refunded, including after failure or process death.
 * This is not a fence around raw SQL, other hosts, or public Worker requests.
 */
export class PilotEmergencyJournal {
  private constructor(private readonly directory: string, private readonly binding: string,
    private readonly envelope: DiscoveryPilotEnvelope) {}

  static open(cwd: string, envelope: DiscoveryPilotEnvelope, activationSha256: string,
    options: { enroll?: boolean; root?: string } = {}): PilotEmergencyJournal {
    if (!/^[a-f0-9]{64}$/.test(activationSha256)) throw new Error("activation_emergency_journal_binding_invalid");
    const directory = join(resolve(options.root ?? join(cwd, ".wrangler", "pilot-emergency")),
      envelope.target.account_id, envelope.target.database_id, activationSha256);
    const binding = JSON.stringify({ format: "gji.pilot.emergency-issuance.v1", activationSha256,
      account: envelope.target.account_id, database: envelope.target.database_id,
      policy: envelope.target.policy_sha256, budgets: envelope.budgets });
    if (options.enroll) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        const fd = openSync(join(directory, "binding.json"), "wx", 0o600);
        try { writeFileSync(fd, binding); fsyncSync(fd); } finally { closeSync(fd); }
        PilotEmergencyJournal.syncDirectory(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const journal = new PilotEmergencyJournal(directory, binding, envelope);
    journal.assertBinding();
    return journal;
  }

  private static syncDirectory(path: string): void {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  private assertBinding(): void {
    try {
      if (!lstatSync(this.directory).isDirectory() ||
          !lstatSync(join(this.directory, "binding.json")).isFile() ||
          readFileSync(join(this.directory, "binding.json"), "utf8") !== this.binding) {
        throw new Error("invalid binding");
      }
    } catch { throw new Error("activation_emergency_journal_unavailable"); }
  }

  /** Full CLI bootstrap is single-issuance; restart uses the stop seam, not rebootstrap. */
  claimLaunch(): void {
    this.assertBinding();
    try { mkdirSync(join(this.directory, "pilot-launch"), { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("activation_pilot_launch_already_issued_use_stop");
      throw error;
    }
    PilotEmergencyJournal.syncDirectory(this.directory);
  }

  markReady(bootstrap = false): void {
    const initial: OrdinaryIssuance = { format: "gji.pilot.ordinary-issuance.v1",
      calls: bootstrap ? 5 : 0, commandBytes: bootstrap ? 16_384 : 0,
      resultBytes: bootstrap ? 32_768 : 0, resultExhausted: false };
    try {
      const fd = openSync(join(this.directory, "ordinary.json"), "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify(initial)); fsyncSync(fd); } finally { closeSync(fd); }
      PilotEmergencyJournal.syncDirectory(this.directory);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    this.readOrdinary();
    try { mkdirSync(join(this.directory, "budget-ready"), { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!lstatSync(join(this.directory, "budget-ready")).isDirectory()) throw new Error("activation_emergency_journal_unavailable");
    PilotEmergencyJournal.syncDirectory(this.directory);
  }

  private readOrdinary(): OrdinaryIssuance {
    this.assertBinding();
    try {
      const value = JSON.parse(readFileSync(join(this.directory, "ordinary.json"), "utf8")) as OrdinaryIssuance;
      const b = this.envelope.budgets;
      if (value.format !== "gji.pilot.ordinary-issuance.v1" || typeof value.resultExhausted !== "boolean" ||
          !Number.isSafeInteger(value.calls) || value.calls < 0 || value.calls > b.max_remote_db_calls - 48 ||
          !Number.isSafeInteger(value.commandBytes) || value.commandBytes < 0 || value.commandBytes > b.max_remote_db_command_bytes - 64_000 ||
          !Number.isSafeInteger(value.resultBytes) || value.resultBytes < 0 || value.resultBytes > b.max_remote_db_result_bytes - 64_000) {
        throw new Error("invalid issuance");
      }
      return value;
    } catch { throw new Error("activation_ordinary_journal_unavailable"); }
  }

  private writeOrdinary(value: OrdinaryIssuance): void {
    const next = join(this.directory, `ordinary-next-${process.pid}`);
    const fd = openSync(next, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(next, join(this.directory, "ordinary.json"));
    PilotEmergencyJournal.syncDirectory(this.directory);
  }

  /** Own admission through result accounting; competing ordinary work fails closed. */
  chargeOrdinary(calls: number, commandBytes: number): OrdinaryAdmission {
    if (!Number.isSafeInteger(calls) || calls < 1 || !Number.isSafeInteger(commandBytes) || commandBytes < 1) {
      throw new Error("activation_ordinary_journal_charge_invalid");
    }
    this.assertBinding();
    const lock = join(this.directory, "ordinary-admission-lock");
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("activation_ordinary_journal_busy_or_interrupted");
      throw error;
    }
    let owned = true;
    const finish = () => {
      if (!owned) return;
      rmdirSync(lock);
      PilotEmergencyJournal.syncDirectory(this.directory);
      owned = false;
    };
    try {
      const value = this.readOrdinary();
      const b = this.envelope.budgets;
      if (value.resultExhausted || value.calls + calls > b.max_remote_db_calls - 48 ||
          value.commandBytes + commandBytes > b.max_remote_db_command_bytes - 64_000 ||
          value.resultBytes + 256 > b.max_remote_db_result_bytes - 64_000) {
        throw new Error("activation_remote_db_command_budget_exhausted");
      }
      value.calls += calls;
      value.commandBytes += commandBytes;
      value.resultBytes += 256;
      this.writeOrdinary(value);
      return {
        recordResult: (bytes) => {
          if (!owned) throw new Error("activation_ordinary_journal_admission_closed");
          try {
            if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("activation_ordinary_journal_charge_invalid");
            const usage = this.readOrdinary();
            const limit = b.max_remote_db_result_bytes - 64_000;
            if (usage.resultBytes + bytes > limit) usage.resultExhausted = true;
            usage.resultBytes = Math.min(usage.resultBytes + bytes, limit);
            this.writeOrdinary(usage);
            return !usage.resultExhausted;
          } catch (error) {
            // Accounting failure AFTER target SQL: leave this owned lock as a
            // durable refusal fence. Never allow unknown result spend to vanish.
            owned = false;
            throw error;
          }
        },
        finish,
      };
    } catch (error) {
      finish();
      throw error;
    }
  }

  issuanceUsage(): { calls: number; commandBytes: number; resultBytes: number } {
    const value = this.readOrdinary();
    return { calls: value.calls + 48, commandBytes: value.commandBytes + 64_000, resultBytes: value.resultBytes + 64_000 };
  }

  /** Burn a complete stop invocation's capacity before it starts any D1 work. */
  allocate(statements: number): EmergencyAdmissionTickets {
    this.claim(statements);
    let remaining = statements;
    return { claim: (count) => {
      if (!Number.isSafeInteger(count) || count < 1 || count > remaining) {
        throw new Error("activation_remote_db_emergency_reserve_exhausted");
      }
      remaining -= count;
    } };
  }

  /** Atomic mkdir arbitrates each of 16 slots across processes, not JS memory. */
  claim(statements: number): void {
    this.assertBinding();
    try {
      if (!lstatSync(join(this.directory, "budget-ready")).isDirectory()) throw new Error("not ready");
    } catch { throw new Error("activation_emergency_journal_unavailable"); }
    if (!Number.isSafeInteger(statements) || statements < 1 || statements > 16) {
      throw new Error("activation_remote_db_emergency_reserve_exhausted");
    }
    let claimed = 0;
    for (let index = 0; index < 16 && claimed < statements; index += 1) {
      try {
        mkdirSync(join(this.directory, `issued-${index}`), { mode: 0o700 });
        // Persist issuance before any D1 call. A partial claim is burned on failure.
        PilotEmergencyJournal.syncDirectory(this.directory);
        claimed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (claimed !== statements) throw new Error("activation_remote_db_emergency_reserve_exhausted");
  }
}
