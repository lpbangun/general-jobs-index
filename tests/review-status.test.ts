// The main suite (`pnpm test`) runs the same review-status lifecycle cases as
// the eval leg (`pnpm exec tsx --test evals/*.test.ts`) — a lifecycle guard
// that only one gate exercises can be dropped by a refactor that passes the
// other. Same shim pattern as `tests/invariants-pin.test.ts`.
import "../evals/review-status.test.ts";
