// The main suite (`pnpm test`) runs the same manifest-validator cases as the
// eval leg (`pnpm exec tsx --test evals/*.test.ts`) — same shim pattern as
// tests/lead-dedupe.test.ts.
import "../evals/manifest-validator.test.ts";
