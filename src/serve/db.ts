// Worker-side D1 adapter.
//
// The read API talks to D1 through the repo's driver seam (`D1Driver`), but it
// must NOT import `src/db/d1-driver.ts`: that module pulls in `node:child_process`
// and miniflare for the Node-side drivers and has no place in the Worker bundle.
// The type is imported type-only (erased at build time) and the binding is
// wrapped structurally here.
import type { D1Driver, D1RunResult, D1Statement } from "../db/d1-driver";

type BindingStatement = {
  bind(...values: unknown[]): BindingStatement;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
};

/** The subset of a D1 binding the read API uses. */
export type WorkerD1Binding = {
  prepare(sql: string): BindingStatement;
  batch(statements: BindingStatement[]): Promise<{ meta?: { changes?: number } }[]>;
};

/** Wrap a D1 binding in the driver seam (read API is read-only in practice). */
export function createWorkerDb(binding: WorkerD1Binding): D1Driver {
  return {
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      const result = await binding.prepare(sql).bind(...params).all<T>();
      return result.results ?? [];
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<D1RunResult> {
      const result = await binding.prepare(sql).bind(...params).run();
      return { changes: Number(result.meta?.changes ?? 0) };
    },
    async batch(statements: readonly D1Statement[]): Promise<D1RunResult[]> {
      if (statements.length === 0) return [];
      const prepared = statements.map((statement) =>
        binding.prepare(statement.sql).bind(...(statement.params ?? [])),
      );
      const results = await binding.batch(prepared);
      return results.map((result) => ({ changes: Number(result.meta?.changes ?? 0) }));
    },
  };
}
