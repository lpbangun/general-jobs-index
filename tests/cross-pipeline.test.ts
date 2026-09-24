// The main suite (`pnpm test`) runs the same cross-pipeline flows as the eval
// leg (`pnpm exec tsx --test evals/*.test.ts`): the full-pipeline cross-flow
// (VAL-CROSS-002, lead → exports with provenance) and the pending-board
// cross-check (VAL-CROSS-003) regress inside `pnpm test`, not only via the
// standalone evidence command. Same shim pattern as
// tests/invariants-pin.test.ts.
import "../evals/cross-pipeline.test.ts";
