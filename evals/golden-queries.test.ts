// Evidence path named by the validation contract for the golden-retrieval gate
// (VAL-EVAL-006): the documented `node --import tsx --test evals/*.test.ts`
// leg runs the SAME frozen-query cases as `pnpm eval`. The cases live in
// `evals/run.ts` (the `pnpm eval` entrypoint), which this shim imports — the
// same pattern `evals/serve-offline.test.ts` uses — so the two legs can never
// drift apart.
import "./run.ts";
