// The main suite (`pnpm test`) runs the same lead-dedupe cases as the eval leg
// (`pnpm exec tsx --test evals/*.test.ts`) — same shim pattern as
// tests/invariants-pin.test.ts.
import "../evals/lead-dedupe.test.ts";
