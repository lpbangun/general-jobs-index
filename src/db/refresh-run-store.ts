// Ported from oh-shi (MIT). Copyright (c) 2026 Logani Paguh Bangun. See LICENSE.
//
// `claimRefreshRun` / `readRefreshRun` / `completeRefreshRun` are the verbatim
// port of oh-shi `lib/data.ts:1092/1100/1117` (closure decision #4): the only
// change is that the caller hands in the driver seam instead of the Worker's
// `env.DB` binding and `ensureDatabase()`.
import type { D1Driver } from "./d1-driver";
import type { RefreshRunStore, StoredRefreshResponse } from "../lib/refresh-idempotency";

type RefreshRunRow = {
  completedAt: string | null;
  httpStatus: number | null;
  responseJson: string | null;
};

/**
 * Atomic first-writer-wins claim of a run key.
 *
 * `INSERT OR IGNORE` reports one changed row for the winner and zero for every
 * other caller — including a caller racing the winner, which is what makes the
 * concurrent case `duplicate_in_progress` instead of a replay.
 */
export async function claimRefreshRun(
  driver: D1Driver,
  runKey: string,
  requestedAt: string,
): Promise<boolean> {
  const result = await driver.run(
    `INSERT OR IGNORE INTO refresh_runs (
      run_key, requested_at, status
    ) VALUES (?, ?, 'running')`,
    [runKey, requestedAt],
  );
  return Number(result.changes || 0) === 1;
}

/**
 * Read a completed run. A response is replayable only when `completed_at`,
 * `response_json` and `http_status` are ALL set — an in-flight run reads as
 * null, which the caller turns into `duplicate_in_progress`.
 */
export async function readRefreshRun<T>(
  driver: D1Driver,
  runKey: string,
): Promise<StoredRefreshResponse<T> | null> {
  const rows = await driver.query<RefreshRunRow>(
    `SELECT completed_at as completedAt,
      http_status as httpStatus, response_json as responseJson
      FROM refresh_runs WHERE run_key=?`,
    [runKey],
  );
  const row = rows[0];
  if (!row?.completedAt || !row.responseJson || !row.httpStatus) return null;
  return {
    completed: true,
    httpStatus: row.httpStatus,
    body: JSON.parse(row.responseJson) as T,
  };
}

/**
 * Durably persist a completed run. The update is conditional on the run still
 * being `running`; zero updated rows means the response was NOT persisted and
 * must never be trusted, so this throws the ported message verbatim.
 */
export async function completeRefreshRun<T>(
  driver: D1Driver,
  runKey: string,
  response: { httpStatus: number; body: T },
): Promise<void> {
  const completedAt = new Date().toISOString();
  const result = await driver.run(
    `UPDATE refresh_runs SET completed_at=?, status='completed',
      http_status=?, response_json=? WHERE run_key=? AND status='running'`,
    [completedAt, response.httpStatus, JSON.stringify(response.body), runKey],
  );
  if (Number(result.changes || 0) !== 1) {
    throw new Error("Refresh run completion was not durably persisted.");
  }
}

/** `RefreshRunStore` (ported `refresh-idempotency.ts`) backed by `refresh_runs`. */
export class D1RefreshRunStore<T> implements RefreshRunStore<T> {
  constructor(private readonly driver: D1Driver) {}

  claim(runKey: string): Promise<boolean> {
    return claimRefreshRun(this.driver, runKey, new Date().toISOString());
  }

  read(runKey: string): Promise<StoredRefreshResponse<T> | null> {
    return readRefreshRun<T>(this.driver, runKey);
  }

  complete(runKey: string, response: StoredRefreshResponse<T>): Promise<void> {
    return completeRefreshRun<T>(this.driver, runKey, {
      httpStatus: response.httpStatus,
      body: response.body,
    });
  }
}
