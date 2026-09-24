# Upstream report — `lib/personio-xml.ts` rejects real Personio XML feeds

**Status:** recorded, NOT fixed in this repository (port fidelity ruling — see below).
**Upstream:** `/home/logani/projects/oh-shi` @ `fd0b8cc` (`lib/personio-xml.ts`).
**Downstream (this repo):** `src/lib/personio-xml.ts` — byte-identical to oh-shi modulo the MIT header line.
**Found by:** M2 `cohort-48-curation` (the personio lane of the frozen cohort target).
**Companion report:** `reports/upstream/is-us-eligible.md` (the other ported gate that
blocks the same bucket).

## Summary

The ported parser accepts only a fixed set of child elements per `<position>`.
Real Personio XML feeds carry additive fields outside that set — the probe pass
recorded `<additionalOffices>` among them — so `parsePersonioPositions` throws
`personio returned an incomplete payload: unexpected position structure` for
boards that *do* have postings. Every probed personio board that carried a
US-relevant posting was unreadable by this parser, so the frozen cohort target's
`personio: 4` bucket could not be sourced honestly and is declared in
`reports/discovery/cohort-shortfall.json` (verdict `NOT CONVERGED`).

## The gap, in code

`src/lib/personio-xml.ts:166-187` (oh-shi `lib/personio-xml.ts:165-185`):

```ts
    const allowedPositionFields = new Set([
      "id",
      "subcompany",
      "office",
      "department",
      "recruitingCategory",
      "name",
      "jobDescriptions",
      "employmentType",
      "seniority",
      "schedule",
      "yearsOfExperience",
      "keywords",
      "occupation",
      "occupationCategory",
      "createdAt",
      "salaryInformation",
    ]);
    if (
      position.text.trim() ||
      position.children.some((node) => !allowedPositionFields.has(node.name))
    ) incomplete("unexpected position structure");
```

Any `<position>` child that is not in that set is a hard failure — there is no
"ignore unknown additive field" path. The failure text comes from the shared
template at `src/lib/personio-xml.ts:27` (oh-shi `:27`):

```ts
  throw new Error(`personio returned an incomplete payload: ${detail}`);
```

`<additionalOffices>` is the recorded real-feed example; the same strictness
applies to every other additive field a feed may carry.

### Secondary strictness (same file, same behavior)

The parser also hard-fails on XML **attributes** (`:110`, "attributes or invalid
element names are not allowed"), unknown character entities, duplicate position
fields, duplicate `<position>` ids, text outside the root element, >16 nesting
depth and >100,000 nodes (`:114`). These are documented here for completeness;
the observed real-feed failure is the field-set check above.

## Verbatim-port proof

```console
$ diff <(tail -n +2 src/lib/personio-xml.ts) /home/logani/projects/oh-shi/lib/personio-xml.ts
$ echo $?
0        # no output: byte-identical modulo the header line
```

## Offline reproduction (no network)

A fixture-shaped feed (only allowed fields) parses; the same feed plus one
`<additionalOffices>` element throws. Probe script `/tmp/gji-upstream-probe.ts`:

```console
$ PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm exec tsx /tmp/gji-upstream-probe.ts
control (allowed field set): parsed 1 position(s): Clinical Nurse Manager
with <additionalOffices>: threw personio returned an incomplete payload: unexpected position structure
```

The same mechanism is pinned by `tests/ats-completeness.test.ts` (an unknown
`<position>` field makes the payload incomplete) and by
`tests/lifecycle-incomplete.test.ts` (the throw quarantines as
`incomplete_payload`); the probe above only adds the recorded real-feed field
name to the picture.

## Recorded probe evidence (the real-feed pass)

These are the recorded results of the cohort probe passes (M2 discovery research
was network-authorized; this re-run did **not** re-probe — the evidence was
conclusive per the skill's shortfall protocol).

`reports/discovery/cohort-research.json` — 6 pool-derived personio boards:

| board_id | result |
|---|---|
| `iits.jobs.personio.de` | parse_error — `personio board iits.jobs.personio.de returned an incomplete payload` |
| `monaco-freunde-gmbh-co-kg.jobs.personio.de` | parse_error — `…returned an incomplete payload` |
| `primestar-hospitality.jobs.personio.de` | parse_error — `…returned an incomplete payload` |
| `reverion.jobs.personio.de` | parse_error — `…returned an incomplete payload` |
| `voiceline.jobs.personio.de` | parse_error — `personio board voiceline.jobs.personio.de returned 404` |
| `rhk.jobs.personio.de` | parses, 0 positions (empty board) |

`reports/discovery/personio-probe.json` — 6 further boards enumerated by public
search for US-location postings:

| board_id | result |
|---|---|
| `mjhotel.jobs.personio.de` | parse_error — `…returned an incomplete payload` |
| `avian.jobs.personio.com` | parse_error — `…returned an incomplete payload` |
| `open.jobs.personio.com` | parse_error — `…returned an incomplete payload` |
| `desotec.jobs.personio.com` | parse_error — `…returned an incomplete payload` |
| `auvesy-mdt-holding-gmbh.jobs.personio.com` | parse_error — `…returned an incomplete payload` |
| `distran.jobs.personio.com` | parses (200) but keeps 0 jobs — all 3 postings rejected by the geography gate (`excluded_non_us: 3`; see the companion report) |

### What the offline suite already pins, and what it cannot

The strictness itself IS pinned offline: `tests/ats-completeness.test.ts:72-84`
("personio: the payload must be strict XML that the ported parser accepts")
asserts that an unknown `<position>` field (`<bonus>1000</bonus>` in that case)
makes the payload incomplete, and `tests/lifecycle-incomplete.test.ts:448-470`
pins the XML → `incomplete_payload` classification. So the rejection is
asserted behavior, not an accident.

What the offline suite cannot catch is the *real-feed* half:
`fixtures/providers/personio-board.xml` is synthetic and uses exactly the allowed
field set, so the suite stays green while every probed real feed failed. A
captured real-feed fixture (a `<workzag-jobs>` document carrying
`<additionalOffices>`) would be needed to catch it offline.

## Downstream handling (unchanged by this report)

- The parser's throw is classified by `unsafeSnapshotReason`
  (`src/lib/canonical-refresh-store.ts:628-636`, `/incomplete payload/i` →
  `incomplete_payload`) and quarantines with **zero job mutation** — a real
  personio board fails loudly, it never fabricates rows.
- The geography counter (`excluded_non_us`) receipts postings the *other* gate
  rejects, so the two gaps together are observable in run/board receipts instead
  of being silent.
- The shortfall record keeps the frozen `personio: 4` target as
  `contract_target` and declares the 4 unreached slots with this evidence.

## Ruling

**PORT FIDELITY RULING (user, 2026-09-24):** `src/lib/personio-xml.ts` STAYS
VERBATIM. The parser is not modified here, and no assertion was weakened to
accommodate it. The gap is recorded in this upstream report instead.

## Suggested upstream change (NOT applied in this repository)

For oh-shi to fix at the source: treat unknown `<position>` children as
ignorable additive fields (or extend the allowed set with the feed's documented
additive fields such as `additionalOffices`), keeping every structural failure
(missing `id`/`office`/`name`, duplicate ids, malformed `jobDescriptions`) hard.
A real-feed fixture (a captured `<workzag-jobs>` document with
`<additionalOffices>`) should land upstream alongside the change so the
regression is offline-testable.
