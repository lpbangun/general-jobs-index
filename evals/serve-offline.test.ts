// Evidence path named by the validation contract for the "no query-time
// crawling" sweep (VAL-INV-010): the runtime leg runs the read API with the
// global fetch replaced by a thrower.
//
// The cases live with the rest of the serve suite (`tests/serve-offline.test.ts`)
// so `pnpm test` runs them too; this file exists so the documented command
// `node --import tsx --test evals/serve-offline.test.ts` is real. The remaining
// read routes (changes/coverage/llms.txt) add their jail cases to the same
// suite file as they land.
import "../tests/serve-offline.test.ts";
