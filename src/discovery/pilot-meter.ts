import { inlineSqlParams, type D1Driver, type D1RunResult, type D1Statement } from "../db/d1-driver";
import type { DiscoveryPilotEnvelope } from "./pilot";
import type { EmergencyAdmissionTickets, OrdinaryAdmission } from "./pilot-emergency-journal";

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function statementBytes(sql: string, params: readonly unknown[] = []): number {
  return utf8Bytes(inlineSqlParams(sql, params));
}

export const PILOT_D1_EMERGENCY_RESERVE = Object.freeze({
  statements: 16,
  calls: 48,
  commandBytes: 64_000,
  resultBytes: 64_000,
  runtimeMs: 360_000,
});

const EMERGENCY_RESULT_BYTES_PER_STATEMENT = 4_000;
const EMERGENCY_RUNTIME_MS_PER_OPERATION = 20_000;

type MeterLane = "ordinary" | "emergency";
type EmergencyUsage = { statements: number; calls: number; commandBytes: number; resultBytes: number; runtimeMs: number };
type Admission = { resultBytes: number; ordinary?: OrdinaryAdmission };

/** Counts aggregate logical D1 statements and SQL/result/runtime budgets, not Cloudflare billing. */
export class MeteredPilotD1Driver implements D1Driver {
  private resultBytes: number;
  private emergencyView: D1Driver | null = null;
  private readonly emergencyUsage: EmergencyUsage = {
    statements: 0, calls: 0, commandBytes: 0, resultBytes: 0, runtimeMs: 0,
  };

  constructor(
    private readonly driver: D1Driver,
    private readonly activationSha256: string,
    private readonly envelope: DiscoveryPilotEnvelope,
    startingResultBytes = 0,
    private readonly emergencyJournal?: EmergencyAdmissionTickets,
  ) {
    this.resultBytes = startingResultBytes;
  }

  /** Reserved for exact activation/window/owned-lease shutdown and terminal receipts only. */
  emergencyDriver(): D1Driver {
    if (!this.emergencyView) {
      this.emergencyView = {
        query: <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
          this.execute([{ sql, params }], "emergency", "query") as Promise<T[]>,
        run: (sql: string, params: readonly unknown[] = []) =>
          this.execute([{ sql, params }], "emergency", "run") as Promise<D1RunResult>,
        batch: (statements: readonly D1Statement[]) =>
          statements.length ? this.execute(statements, "emergency", "batch") as Promise<D1RunResult[]> : Promise.resolve([]),
      };
    }
    return this.emergencyView;
  }

  /** Healthy per-source lease cleanup is ordinary work, not an emergency. */
  leaseCleanupDriver(): D1Driver {
    const execute = async (statements: readonly D1Statement[], method: "query" | "run" | "batch") => {
      let admission: Admission;
      try { admission = await this.reserve(statements, "ordinary"); }
      catch (error) {
        // This exact error comes from failed admission BEFORE target SQL starts.
        // Never retry a target/transport/readback failure (outcome may be unknown).
        if (!(error instanceof Error) || error.message !== "activation_remote_db_command_budget_exhausted") throw error;
        return this.execute(statements, "emergency", method);
      }
      return this.executeAdmitted(statements, "ordinary", method, admission);
    };
    return {
      query: <T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
        execute([{ sql, params }], "query") as Promise<T[]>,
      run: (sql, params = []) => execute([{ sql, params }], "run") as Promise<D1RunResult>,
      batch: (statements) => statements.length
        ? execute(statements, "batch") as Promise<D1RunResult[]> : Promise.resolve([]),
    };
  }

  /** Diagnostic instance-local usage only; durable counters/journal are authoritative. */
  emergencyUsageSnapshot(): Readonly<EmergencyUsage> {
    return { ...this.emergencyUsage };
  }

  sharedAccountingSnapshot(): { calls: number; commandBytes: number; resultBytes: number } | null {
    return this.emergencyJournal?.issuanceUsage?.() ?? null;
  }

  private async reserve(statements: readonly D1Statement[], lane: MeterLane): Promise<Admission> {
    const targetCalls = Math.max(1, statements.length);
    const targetBytes = statements.reduce((sum, item, index) =>
      sum + statementBytes(item.sql, item.params) + (index ? 2 : 0), 0);
    const emergency = lane === "emergency";
    const reservedCalls = targetCalls + (emergency ? 1 : 2);
    const reservedResultBytes = emergency ? targetCalls * EMERGENCY_RESULT_BYTES_PER_STATEMENT : 0;
    const reservedRuntimeMs = emergency ? EMERGENCY_RUNTIME_MS_PER_OPERATION : 0;
    const reserveSql = emergency ? `UPDATE discovery_pilot_budget SET
      emergency_used_statements=emergency_used_statements+?,
      emergency_used_calls=emergency_used_calls+?,
      emergency_used_command_bytes=emergency_used_command_bytes+?,
      emergency_used_result_bytes=emergency_used_result_bytes+?,
      emergency_used_runtime_ms=emergency_used_runtime_ms+?,
      used_runtime_ms=used_runtime_ms+?
      WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=?
        AND emergency_reserve_booked=1
        AND emergency_used_statements+?<=16 AND emergency_used_calls+?<=48
        AND emergency_used_command_bytes+?<=64000 AND emergency_used_result_bytes+?<=64000
        AND emergency_used_runtime_ms+?<=360000
        AND used_remote_db_calls<=max_remote_db_calls
        AND used_remote_db_command_bytes<=max_remote_db_command_bytes
        AND used_remote_db_result_bytes<=max_remote_db_result_bytes
        AND used_runtime_ms+reserved_runtime_ms+?<=max_total_runtime_ms` : `UPDATE discovery_pilot_budget
      SET used_remote_db_calls=used_remote_db_calls+?,
          used_remote_db_command_bytes=used_remote_db_command_bytes+?,
          used_remote_db_result_bytes=used_remote_db_result_bytes+256
      WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=?
        AND emergency_reserve_booked=1
        AND used_remote_db_calls+?<=max_remote_db_calls
        AND used_remote_db_command_bytes+?<=max_remote_db_command_bytes
        AND used_remote_db_result_bytes+256<=max_remote_db_result_bytes
        AND ordinary_result_exhausted=0`;
    const resultSql = `UPDATE discovery_pilot_budget
      SET ordinary_result_exhausted=CASE WHEN used_remote_db_result_bytes+?>max_remote_db_result_bytes
          THEN 1 ELSE ordinary_result_exhausted END,
          used_remote_db_result_bytes=MIN(used_remote_db_result_bytes+?,max_remote_db_result_bytes)
      WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=?
      RETURNING ordinary_result_exhausted`;
    let commandBytes = targetBytes + 256;
    let reserveParams: unknown[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      reserveParams = emergency
        ? [targetCalls, reservedCalls, commandBytes, reservedResultBytes, reservedRuntimeMs, reservedRuntimeMs,
          this.activationSha256, this.activationSha256, this.envelope.target.policy_sha256,
          targetCalls, reservedCalls, commandBytes, reservedResultBytes, reservedRuntimeMs, reservedRuntimeMs]
        : [reservedCalls, commandBytes, this.activationSha256, this.activationSha256,
          this.envelope.target.policy_sha256, reservedCalls, commandBytes];
      const ledgerBytes = statementBytes(reserveSql, reserveParams) + (emergency ? 0 :
        statementBytes(resultSql, [99_999_999_999,99_999_999_999,this.activationSha256,
          this.activationSha256,this.envelope.target.policy_sha256]));
      const next = targetBytes + ledgerBytes;
      if (next === commandBytes) break;
      commandBytes = next;
    }
    let ordinary: OrdinaryAdmission | undefined;
    if (emergency) {
      // One ticket covers at most 3 calls/4000 SQL bytes/4000 result bytes.
      // All 16 tickets' worst-case costs were booked inside the global caps.
      if (!this.emergencyJournal) throw new Error("activation_emergency_journal_unavailable");
      if (commandBytes > targetCalls * 4_000) throw new Error("activation_remote_db_emergency_command_reservation_exceeded");
      this.emergencyJournal.claim(targetCalls);
    } else {
      if (!this.emergencyJournal?.chargeOrdinary) throw new Error("activation_ordinary_journal_unavailable");
      // Unlike a conditional D1 UPDATE, this shared issuance debit accounts for
      // an attempted enforcing write even when its D1 predicate rejects it.
      ordinary = this.emergencyJournal.chargeOrdinary(reservedCalls, commandBytes);
    }
    try {
      const result = await this.driver.run(reserveSql, reserveParams);
      if (result.changes !== 1) {
        throw new Error(emergency ? "activation_remote_db_emergency_reserve_exhausted" :
          "activation_remote_db_command_budget_exhausted");
      }
    } catch (error) {
      ordinary?.finish();
      throw error;
    }
    if (emergency) {
      this.emergencyUsage.statements += targetCalls;
      this.emergencyUsage.calls += reservedCalls;
      this.emergencyUsage.commandBytes += commandBytes;
      this.emergencyUsage.resultBytes += reservedResultBytes;
      this.emergencyUsage.runtimeMs += reservedRuntimeMs;
    }
    // Keep 256 bytes for the enforcing UPDATE's result, already in the escrow.
    return { resultBytes: emergency ? reservedResultBytes - 256 : 0, ordinary };
  }

  private async recordResult<T>(value: T, lane: MeterLane, admission: Admission): Promise<T> {
    const bytes = utf8Bytes(JSON.stringify(value) ?? "null");
    if (lane === "emergency") {
      if (bytes > admission.resultBytes) throw new Error("activation_remote_db_emergency_result_reservation_exceeded");
      return value;
    }
    if (!admission.ordinary) throw new Error("activation_ordinary_journal_unavailable");
    const issuedResultFits = admission.ordinary.recordResult(bytes);
    const [result] = await this.driver.query<{ ordinary_result_exhausted: number }>(`UPDATE discovery_pilot_budget
      SET ordinary_result_exhausted=CASE WHEN used_remote_db_result_bytes+?>max_remote_db_result_bytes
          THEN 1 ELSE ordinary_result_exhausted END,
          used_remote_db_result_bytes=MIN(used_remote_db_result_bytes+?,max_remote_db_result_bytes)
      WHERE id=1 AND activation_sha256=? AND envelope_sha256=? AND policy_sha256=?
      RETURNING ordinary_result_exhausted`,
    [bytes, bytes, this.activationSha256, this.activationSha256, this.envelope.target.policy_sha256]);
    if (!result) throw new Error("activation_remote_db_result_meter_unavailable");
    this.resultBytes = Math.min(this.resultBytes + bytes, this.envelope.budgets.max_remote_db_result_bytes);
    if (!issuedResultFits || Number(result.ordinary_result_exhausted) !== 0) throw new Error("activation_remote_db_result_budget_exhausted");
    return value;
  }

  private async execute(
    statements: readonly D1Statement[],
    lane: MeterLane,
    method: "query" | "run" | "batch",
  ): Promise<unknown> {
    const admission = await this.reserve(statements, lane);
    return this.executeAdmitted(statements, lane, method, admission);
  }

  private async executeAdmitted(
    statements: readonly D1Statement[], lane: MeterLane,
    method: "query" | "run" | "batch", admission: Admission,
  ): Promise<unknown> {
    try {
      let value: unknown;
      if (method === "query") {
        const statement = statements[0]!;
        value = await this.driver.query(statement.sql, statement.params ?? []);
      } else if (method === "run") {
        const statement = statements[0]!;
        value = await this.driver.run(statement.sql, statement.params ?? []);
      } else {
        value = await this.driver.batch(statements);
      }
      return await this.recordResult(value, lane, admission);
    } finally {
      admission.ordinary?.finish();
    }
  }

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.execute([{ sql, params }], "ordinary", "query") as Promise<T[]>;
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<D1RunResult> {
    return this.execute([{ sql, params }], "ordinary", "run") as Promise<D1RunResult>;
  }

  async batch(statements: readonly D1Statement[]): Promise<D1RunResult[]> {
    if (statements.length === 0) return [];
    return this.execute(statements, "ordinary", "batch") as Promise<D1RunResult[]>;
  }
}
