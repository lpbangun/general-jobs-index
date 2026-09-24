# Upstream report — `isUsEligible` misses US state names and the `(US)` parenthetical

**Status:** recorded, NOT fixed in this repository (port fidelity ruling — see below).
**Upstream:** `/home/logani/projects/oh-shi` @ `fd0b8cc` (`lib/job-normalization.ts`, `isUsEligible` at `:67`, the regex at `:70`).
**Downstream (this repo):** `src/lib/job-normalization.ts` — `isUsEligible` at `:80`, the regex at `:83-84`. The gate body is byte-identical to oh-shi; the only difference in the file is the additive `GeographyRejectionCounter` type (`:21`), which observes rejections without influencing the verdict.
**Found by:** M2 `cohort-48-curation` (observed while verifying `distran.jobs.personio.com`).
**Companion report:** `reports/upstream/personio-xml.md` (the parser gap that blocks most of the same bucket).

## Summary

The ported `usSignal` regex recognizes country tokens (`united states`, `usa`),
the `us only` literal, the `remote … us` shapes (`Remote (US)`, `Remote - US`,
`remote us`) and a hard-coded list of US **cities**. It does not recognize US
**state names**, and it does not recognize a `(US)` parenthetical attached to
anything else. A genuine US posting located `Remote Texas (US)` is therefore
rejected; `Texas` alone is rejected; only the city-list cities and the exact
`remote … us` shapes pass.

## The gap, in code

`src/lib/job-normalization.ts:80-92` (oh-shi `lib/job-normalization.ts:67-79`):

```ts
export function isUsEligible(job: CanonicalJobInput) {
  const country = (job.address?.postalAddress?.addressCountry || "").trim();
  const location = (job.location || "").trim();
  const usSignal =
    /\b(?:united states|usa|u\.s\.|us only|remote(?:\s*[-/(]\s*|\s+)us|new york|san francisco|washington(?:,? dc)?|boston|seattle|austin|los angeles|chicago|denver|atlanta|miami|portland|philadelphia|palo alto|mountain view|brooklyn)\b/i;
  if (/^(?:united states|us|usa)$/i.test(country) || usSignal.test(location)) return true;
  if (country && !/^(?:worldwide|global|anywhere)$/i.test(country)) return false;
  if (job.isRemote !== true) return false;
  // A bare/global remote designation is US-eligible. A location naming another
  // country is not treated as US evidence merely because the role is remote.
  return !location ||
    /^(?:remote|remote[- /](?:global|worldwide)|global|worldwide|anywhere)$/i.test(location);
}
```

Consequences of the alternation as written:

- **State names are absent.** `Texas` alone → `false`; `Austin, TX` → `true`
  only because `austin` is in the city list, not because `TX` is a state.
- **The `(US)` parenthetical is only recognized directly after `remote`**
  (`remote(?:\s*[-/(]\s*|\s+)us`). `Remote Texas (US)` → `false`; `Remote (US)`
  and `Remote - US` → `true`.
- **The `u\.s\.` alternative cannot match a trailing dotted abbreviation**
  (`\b` + trailing punctuation): `u.s.` → `false`, `U.S. based` → `false`.
- **`us based` is not a signal** — the literal is `us only`.

## Offline reproduction (no network)

Probe script `/tmp/gji-upstream-probe.ts`:

```console
$ PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm exec tsx /tmp/gji-upstream-probe.ts
isUsEligible("Remote Texas (US)") = false
isUsEligible("Texas") = false
isUsEligible("Remote (US)") = true
isUsEligible("Remote - US") = true
isUsEligible("Austin, TX") = true
isUsEligible("New York, NY") = true
isUsEligible("u.s.") = false
isUsEligible("us based") = false
isUsEligible("us only") = true
isUsEligible("Remote") = true
```

The same vectors are pinned by `tests/is-us-eligible.test.ts`
(`"a state name plus (US) parenthetical is not a US signal (observed cohort
finding)"` and `"ported US-signal regex quirks are preserved, not corrected"`),
so the behavior is asserted, not merely documented.

## Recorded cohort evidence

`reports/discovery/personio-probe.json` — `distran.jobs.personio.com`:

- the board's XML feed parses (HTTP 200) and yields postings,
- `verification.jobs: 0`, `verification.excluded_non_us: 3` — every posting was
  rejected by this gate,
- the recorded US-location posting is `Field Application Engineer, Remote Texas
  (US)` (`evidence_note`), i.e. the rejection vector above.

`reports/discovery/cohort-research.json` — the 2 recruitee boards
(`odysseyhotelgroup`, `thehospitalityrecruiters`) are verified-fetchable but
currently carry only non-US postings; the shortfall record flags them as the
first prove-or-retire candidates.

## Impact

- Real US postings whose location string uses a state name or a `(US)`
  parenthetical are excluded from the index, and a board carrying only such
  postings looks empty (`jobs: 0`). This is one of the two reasons the frozen
  cohort target's `personio: 4` bucket is 0 achieved.
- The exclusion is **receipted, not silent**: the additive
  `GeographyRejectionCounter` (`src/lib/job-normalization.ts:21`) is passed
  alongside the normalize call and persisted as `excluded_non_us` in the
  board/run receipts (VAL-LIFE-005 / VAL-CROSS-002 step 9). The counter never
  influences the gate's verdict — the ported gate still decides, and still drops.
- The geography label of stored rows (`geography_status`) is the contract's
  "US-eligible postings, including global/unspecified remote" label, so a
  posting either lands with that label or is counted in `excluded_non_us`.

## Ruling

**PORT FIDELITY RULING (user, 2026-09-24):** `isUsEligible` STAYS VERBATIM. The
gate is not modified here, and no assertion was weakened to accommodate it. The
gap is recorded in this upstream report instead. (The previously documented
global-remote single-separator quirk — `"Remote - global"` → `false` — is a
separate, already-amended verbatim behavior; see
`validation-contract.md` VAL-LIFE-006's 2026-09-23 amendment.)

## Suggested upstream change (NOT applied in this repository)

For oh-shi to fix at the source: add a US state-name alternation
(`\b(?:AL|AK|…|WY)\b` as a whole word, or the full state names) and accept a
`(US)` / `[US]` / `- US` country parenthetical independent of the preceding word
(`\(us\)`), while keeping the existing city list and the `remote … us` shapes.
The `u\.s\.` `\b` quirk and the `us only` literal should be decided explicitly
rather than left implicit. Any such change should land upstream with the vectors
in `tests/is-us-eligible.test.ts` extended to the new shapes, so both repos can
pin the same behavior.
