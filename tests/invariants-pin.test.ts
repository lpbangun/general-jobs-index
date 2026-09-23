// The main suite (`pnpm test`, VAL-BUILD-002) runs the same invariant pins as
// the eval leg (`pnpm exec tsx --test evals/*.test.ts`, the VAL-INV-006/007
// evidence line) — a guard that only one gate exercises can be dropped by a
// refactor that passes the other. Same shim pattern as
// evals/golden-queries.test.ts.
import "../evals/invariants-pin.test.ts";
