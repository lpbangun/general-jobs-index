// The main suite (`pnpm test`) runs the same board-resolution cases as the eval
// leg (`pnpm exec tsx --test evals/*.test.ts`) — same shim pattern as
// tests/lead-dedupe.test.ts.
import "../evals/board-resolution.test.ts";
