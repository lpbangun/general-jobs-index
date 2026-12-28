// DB seam (architecture.md §4.2): every database access in this repo goes through
// a `D1Driver`.
//
//   * `MiniflareD1Driver` — offline tests/dev: a miniflare 5-alpha simulated D1
//     (the classic `new Miniflare({...})` constructor throws; options MUST be
//     wrapped with `convertV4MiniflareOptions()`).
//   * `WranglerRemoteDriver` — real cycles: batched `wrangler d1 execute
//     general-jobs-index --remote` calls (≈5.5 s per invocation, so one call per
//     batch, never one per statement). A batch whose SQL crosses the OS's
//     per-argument limit is packed into several invocations by byte budget
//     (`chunkRenderedStatements`) — the limit is real: a 327 KB command fails
//     with `spawn E2BIG` before wrangler ever runs. The spawned process is
//     injectable, which keeps the command construction and output parsing
//     testable offline.
//
// The driver is typed structurally on purpose: the ambient globals in this repo
// are Node's, and the binding only has to expose `prepare().bind().all()/.run()`
// plus `batch()`.
import { spawn as nodeSpawn } from "node:child_process";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export type D1Statement = { sql: string; params?: readonly unknown[] };
export type D1RunResult = { changes: number };
export type D1QueryResult<T> = { results: T[]; changes: number };

/** Driver seam: reads (`query`), writes (`run`) and batched writes (`batch`). */
export type D1Driver = {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
  run(sql: string, params?: readonly unknown[]): Promise<D1RunResult>;
  batch(statements: readonly D1Statement[]): Promise<D1RunResult[]>;
};

/** Minimal shape of a D1 binding (`env.DB`, or miniflare's simulated one). */
export type D1ResultLike<T> = { results?: T[]; meta?: { changes?: number } };
export type D1PreparedStatementLike = {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
};
export type D1BindingLike = {
  prepare(sql: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<unknown>[]>;
};

/** Error raised for a SQL failure reported by the remote `wrangler` invocation. */
export class D1SqlError extends Error {
  readonly text: string;

  constructor(text: string) {
    super(text);
    this.name = "D1SqlError";
    this.text = text;
  }
}

/**
 * Hard cap on ONE argument of a spawned process on Linux: `MAX_ARG_STRLEN`
 * (32 pages = 128 KiB). A `wrangler d1 execute --command <sql>` invocation whose
 * SQL crosses it fails inside `execve` with `spawn E2BIG` — observed on the
 * first real cycle, where a board's first persist chunk measured 327 KB and the
 * whole board was receipted `failed` for an argument-length limit rather than a
 * data problem.
 */
export const MAX_COMMAND_ARG_BYTES = 128 * 1024;

/**
 * The SQL budget one `--command` invocation is packed to. Comfortably under
 * `MAX_COMMAND_ARG_BYTES` so a chunk boundary never lands on the hard cap, and
 * counted in UTF-8 bytes (a description full of non-ASCII text costs more bytes
 * than characters).
 */
export const COMMAND_BUDGET_BYTES = 96 * 1024;

/** Join rendered statements the way one invocation sends them. */
export function joinCommandSql(rendered: readonly string[]): string {
  return rendered.join(";\n");
}

/**
 * Pack rendered statements into invocations whose joined command stays under
 * `budgetBytes`.
 *
 * Statement order is preserved and a statement is never split: the caller's
 * per-statement result mapping (and D1's per-statement `changes`) survives the
 * split. A statement larger than the budget travels alone — and
 * `executeChunk` then reports its real size instead of letting `execve` fail.
 */
export function chunkRenderedStatements(
  rendered: readonly string[],
  budgetBytes = COMMAND_BUDGET_BYTES,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const sql of rendered) {
    const bytes = Buffer.byteLength(sql, "utf8");
    const separatorBytes = current.length ? 2 : 0;
    if (current.length && currentBytes + separatorBytes + bytes > budgetBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    currentBytes += (current.length ? 2 : 0) + bytes;
    current.push(sql);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// ---------------------------------------------------------------------------
// MiniflareD1Driver
// ---------------------------------------------------------------------------

/** The simulated worker script: miniflare needs a worker, the driver only uses its D1 binding. */
const SIMULATED_SCRIPT = "export default { fetch() { return new Response('ok') } }";

export type MiniflareD1Options = {
  /** D1 binding name inside the simulated worker (default `DB`). */
  binding?: string;
  /** Logical database name (default `general-jobs-index`). */
  databaseName?: string;
  /** Persist simulated state under this root instead of an in-memory instance. */
  persistTo?: string;
};

export class MiniflareD1Driver implements D1Driver {
  private constructor(
    private readonly db: D1BindingLike,
    private readonly miniflare: Miniflare | null,
  ) {}

  /** Boot a simulated worker and take its D1 binding. */
  static async create(options: MiniflareD1Options = {}): Promise<MiniflareD1Driver> {
    const binding = options.binding ?? "DB";
    const miniflare = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: SIMULATED_SCRIPT,
        d1Databases: { [binding]: options.databaseName ?? "general-jobs-index" },
        ...(options.persistTo ? { resourcePersistencePath: options.persistTo } : {}),
      }),
    );
    const db = (await miniflare.getD1Database(binding)) as unknown as D1BindingLike;
    return new MiniflareD1Driver(db, miniflare);
  }

  /** Wrap an existing binding (e.g. a Worker `env.DB`) without owning its lifecycle. */
  static fromBinding(db: D1BindingLike): MiniflareD1Driver {
    return new MiniflareD1Driver(db, null);
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    const result = await this.db.prepare(sql).bind(...params).all<T>();
    return result.results ?? [];
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<D1RunResult> {
    const result = await this.db.prepare(sql).bind(...params).run();
    return { changes: Number(result.meta?.changes ?? 0) };
  }

  async batch(statements: readonly D1Statement[]): Promise<D1RunResult[]> {
    if (statements.length === 0) return [];
    const prepared = statements.map((statement) =>
      this.db.prepare(statement.sql).bind(...(statement.params ?? [])),
    );
    const results = await this.db.batch(prepared);
    return results.map((result) => ({ changes: Number(result.meta?.changes ?? 0) }));
  }

  /** Shut the simulated worker down (no-op for a wrapped binding). */
  async dispose(): Promise<void> {
    await this.miniflare?.dispose();
  }
}

// ---------------------------------------------------------------------------
// WranglerRemoteDriver
// ---------------------------------------------------------------------------

export type WranglerCommandResult = { code: number; stdout: string; stderr: string };
export type WranglerSpawn = (args: readonly string[]) => Promise<WranglerCommandResult>;

/** `--remote` (real cycles, the default) or `--local` (wrangler dev's D1 state). */
export type WranglerDriverMode = "remote" | "local";

export type WranglerRemoteOptions = {
  /** Database name as known to wrangler (default `general-jobs-index`). */
  database?: string;
  /** Executable to run (default `wrangler`, resolved from PATH). */
  binary?: string;
  /** Working directory for the invocation (default: this process's cwd). */
  cwd?: string;
  /** Injectable process runner (offline tests supply a fake). */
  spawn?: WranglerSpawn;
  /** Kill an owned Wrangler child if the command exceeds this duration. */
  commandTimeoutMs?: number;
  /** v4 supervised collector commands stay inside its absolute-lifetime process group. */
  detachedCommands?: boolean;
  /** Target database (default `remote` — real cycles never write local by accident). */
  mode?: WranglerDriverMode;
  /**
   * Local persist root (`--persist-to`). Only meaningful with `mode: "local"`;
   * share it with `wrangler dev` so both see the same local D1 state.
   */
  persistTo?: string;
};

export type WranglerStatementResult = { results: unknown[]; changes: number };

/**
 * Render a SQL string with `?` placeholders replaced by literals.
 *
 * The CLI cannot bind parameters, so values are inlined. Placeholders inside
 * string literals and comments are left alone, and string values are escaped by
 * doubling quotes — a value never terminates the statement it belongs to.
 */
export function inlineSqlParams(sql: string, params: readonly unknown[]): string {
  let out = "";
  let next = 0;
  let quoteEnd: string | null = null;
  let inLineComment = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const following = sql[index + 1];
    if (quoteEnd) {
      out += char;
      if (char === quoteEnd) {
        if (following === quoteEnd) {
          out += following;
          index += 1;
        } else {
          quoteEnd = null;
        }
      }
      continue;
    }
    if (inLineComment) {
      out += char;
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (char === "-" && following === "-") {
      inLineComment = true;
      out += char;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quoteEnd = char;
      out += char;
      continue;
    }
    if (char === "?") {
      if (next >= params.length) throw new Error("SQL placeholder count exceeds bound parameters.");
      out += sqlLiteral(params[next]);
      next += 1;
      continue;
    }
    out += char;
  }
  if (next !== params.length) {
    throw new Error("Bound parameter count exceeds SQL placeholders.");
  }
  return out;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Cannot bind a non-finite number.");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`Cannot bind a ${typeof value} value to SQL.`);
}

/** Parse the JSON payload of a `wrangler d1 execute --json` invocation. */
export function parseWranglerOutput(stdout: string): unknown {
  const lines = stdout.split("\n");
  const start = lines.findIndex((line) => line.trimStart().startsWith("["));
  if (start >= 0) {
    const payload = lines.slice(start).join("\n").trim();
    try {
      return JSON.parse(payload);
    } catch {
      // fall through to the error-object path below
    }
  }
  const objectStart = lines.findIndex((line) => line.trimStart().startsWith("{"));
  if (objectStart >= 0) {
    const payload = lines.slice(objectStart).join("\n").trim();
    try {
      const parsed = JSON.parse(payload) as { error?: { text?: string; message?: string } };
      if (parsed.error) {
        throw new D1SqlError(parsed.error.text ?? parsed.error.message ?? "D1 statement failed.");
      }
    } catch (error) {
      if (error instanceof D1SqlError) throw error;
    }
  }
  throw new Error(`Unexpected wrangler d1 output: ${stdout.trim().slice(0, 400)}`);
}

export class WranglerRemoteDriver implements D1Driver {
  private readonly database: string;
  private readonly binary: string;
  private readonly cwd: string | undefined;
  private readonly spawn: WranglerSpawn;
  private readonly mode: WranglerDriverMode;
  private readonly persistTo: string | undefined;
  private readonly commandTimeoutMs: number | undefined;
  private readonly detachedCommands: boolean;

  constructor(options: WranglerRemoteOptions = {}) {
    this.database = options.database ?? "general-jobs-index";
    this.binary = options.binary ?? "wrangler";
    this.cwd = options.cwd;
    this.spawn = options.spawn ?? this.defaultSpawn;
    this.mode = options.mode ?? "remote";
    this.persistTo = options.persistTo;
    if (options.commandTimeoutMs !== undefined &&
        (!Number.isSafeInteger(options.commandTimeoutMs) || options.commandTimeoutMs < 1)) {
      throw new Error("Wrangler command timeout must be a positive safe integer.");
    }
    this.commandTimeoutMs = options.commandTimeoutMs;
    this.detachedCommands = options.detachedCommands ?? true;
  }

  /** Which D1 this driver writes: the live database or wrangler's local state. */
  get target(): WranglerDriverMode {
    return this.mode;
  }

  private signalOwnedProcessGroup(child: ReturnType<typeof nodeSpawn>, signal: NodeJS.Signals): void {
    if (this.detachedCommands && process.platform !== "win32" && child.pid) {
      try { process.kill(-child.pid, signal); return; } catch { /* fall through to the direct child */ }
    }
    child.kill(signal);
  }

  private defaultSpawn: WranglerSpawn = (args) =>
    new Promise((resolve, reject) => {
      const child = nodeSpawn(this.binary, [...args], {
        cwd: this.cwd,
        ...(this.commandTimeoutMs !== undefined ? { detached: this.detachedCommands } : {}),
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      if (this.commandTimeoutMs !== undefined) {
        timeout = setTimeout(() => {
          timedOut = true;
          this.signalOwnedProcessGroup(child, "SIGTERM");
          forceKill = setTimeout(() => this.signalOwnedProcessGroup(child, "SIGKILL"), 1_000);
          forceKill.unref();
        }, this.commandTimeoutMs);
        timeout.unref();
      }
      const clearTimers = () => {
        if (timeout) clearTimeout(timeout);
        if (forceKill) clearTimeout(forceKill);
      };
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", (error) => { clearTimers(); reject(error); });
      child.on("close", (code, signal) => {
        clearTimers();
        const timeoutNote = timedOut
          ? `Wrangler child was terminated after ${this.commandTimeoutMs}ms (signal=${signal ?? "none"}, exit=${code ?? "unknown"}).`
          : "";
        resolve({ code: timedOut ? 1 : code ?? 1, stdout,
          stderr: timeoutNote ? `${stderr}${stderr ? "\n" : ""}${timeoutNote}` : stderr });
      });
    });

  async query<T = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    const [result] = await this.execute([{ sql, params }]);
    return result.results as T[];
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<D1RunResult> {
    if (this.mode === "local") {
      // `wrangler d1 execute --local` reports only `duration` in `meta`, so the
      // affected-row count is read back from SQLite itself: `changes()` runs in
      // the same session and therefore sees exactly the statement above — which
      // is why both statements travel in ONE invocation, never split by budget.
      const results = await this.executeChunk([
        this.render({ sql, params }),
        this.render({ sql: "SELECT changes() AS changes" }),
      ]);
      const row = results[1]?.results[0] as { changes?: number } | undefined;
      return { changes: Number(row?.changes ?? 0) };
    }
    const [result] = await this.execute([{ sql, params }]);
    return { changes: result.changes };
  }

  async batch(statements: readonly D1Statement[]): Promise<D1RunResult[]> {
    if (statements.length === 0) return [];
    const results = await this.execute(statements);
    return results.map((result) => ({ changes: result.changes }));
  }

  /** Render one statement the way the CLI receives it (params inlined). */
  private render(statement: D1Statement): string {
    return inlineSqlParams(
      statement.sql.trim().replace(/;+$/, ""),
      statement.params ?? [],
    );
  }

  /**
   * `wrangler d1 execute` for a whole batch: ONE invocation per byte-budget
   * chunk (see `chunkRenderedStatements`), never one per statement.
   */
  private async execute(statements: readonly D1Statement[]): Promise<WranglerStatementResult[]> {
    const rendered = statements.map((statement) => this.render(statement));
    const results: WranglerStatementResult[] = [];
    for (const chunk of chunkRenderedStatements(rendered)) {
      results.push(...(await this.executeChunk(chunk)));
    }
    return results;
  }

  /** One `wrangler d1 execute --remote|--local` invocation for these statements. */
  private async executeChunk(rendered: readonly string[]): Promise<WranglerStatementResult[]> {
    const command = joinCommandSql(rendered);
    const commandBytes = Buffer.byteLength(command, "utf8");
    if (commandBytes > MAX_COMMAND_ARG_BYTES) {
      throw new Error(
        `A single statement renders to ${commandBytes} bytes, above the ${MAX_COMMAND_ARG_BYTES}-byte ` +
          "argument limit of one wrangler d1 execute invocation.",
      );
    }
    const args = [
      "d1",
      "execute",
      this.database,
      this.mode === "local" ? "--local" : "--remote",
      "--json",
      "-y",
      ...(this.persistTo ? ["--persist-to", this.persistTo] : []),
      "--command",
      command,
    ];
    const { code, stdout, stderr } = await this.spawn(args);
    if (code !== 0) {
      throw new Error(
        `wrangler d1 execute failed (exit ${code}): ${(stderr || stdout).trim().slice(0, 400)}`,
      );
    }
    const parsed = parseWranglerOutput(stdout);
    if (!Array.isArray(parsed)) {
      throw new Error(`wrangler d1 execute returned no result array: ${stdout.trim().slice(0, 400)}`);
    }
    if (parsed.length !== rendered.length) {
      throw new Error(
        `wrangler d1 execute returned ${parsed.length} results for ${rendered.length} statements.`,
      );
    }
    return parsed.map((entry) => {
      const record = (entry ?? {}) as {
        results?: unknown[];
        meta?: { changes?: number };
        error?: { text?: string };
      };
      if (record.error) throw new D1SqlError(record.error.text ?? "D1 statement failed.");
      return {
        results: Array.isArray(record.results) ? record.results : [],
        changes: Number(record.meta?.changes ?? 0),
      };
    });
  }
}
