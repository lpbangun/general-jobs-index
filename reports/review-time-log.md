# Discovery review-time log (M2 — D5 cost accounting input)

Real review minutes spent on this mission's signal-first discovery leg, recorded
per SOURCE and per EMPLOYER/LEAD so the D5 report can compute cost-per-employer
(review time) alongside request counts. Minutes are wall-clock for this session
(2026-09-23, `discovery-research-worker`); they are estimates of the actual
review work, not a synthetic constant — the reviewer records what was done, not
what a formula would like.

## Per-source permission review (receipt work, BEFORE any collection)

| source_id | kind | minutes | what was reviewed | outcome (access_mode) |
|---|---|---|---|---|
| `dol-oflc-lca-disclosure` | lca_filing | 4 | data page, robots.txt, website policies — probed with the review UA and a browser UA | `awaiting_permission` (HTTP 403 edge block; robots/terms unverifiable) |
| `uscis-h1b-employer-data-hub` | lca_filing | 3 | hub page, robots.txt, the 2024 CSV export URL | `awaiting_permission` (HTTP 403 edge block) |
| `cambridge-lca-perm-open-data` | lca_filing | 4 | portal robots, dataset license (PDDL), row schema, employer-name check | `public_page` (cleared; yields no employer leads by data shape) |
| `hn-who-is-hiring` | cleared_index | 3 | robots (404 = none), HN legal terms, endpoint probe, thread/comment structure | `public_page` |
| `himalayas-remote-jobs` | cleared_index | 2 | robots (Allow, paging disallowed), terms, feed shape + cursor paging | `public_page` |
| `arbeitnow-job-board` | cleared_index | 2 | robots (empty Disallow), terms, feed shape (2.0 MB) | `public_page` |
| `remoteok-api` | cleared_index | 3 | robots (Allow, crawl-delay 1), legal/API terms (attribution + link-back), feed shape | `public_page` (attribution obligation recorded) |
| `nyc-jobs-postings` | open_dataset | 3 | portal robots, NYC Open Data terms, row schema, agency field | `public_page` |
| `workintexas-job-bank` | sector_directory | 1 | robots.txt | `awaiting_permission` (explicit `Disallow: /`) |
| `remotive-remote-jobs` | cleared_index | 2 | robots.txt (job paths disallowed), terms | `awaiting_permission` |
| `higheredjobs-education-board` | sector_directory | 2 | robots.txt (permissive), terms page (NOINDEX stub, no permission stated) | `awaiting_permission` |
| `apprenticeship-gov-active-programs` | open_dataset | 2 | robots.txt, data hub page, delivery mechanism (embedded Tableau, no bulk export) | `manual_import` |

**Source review subtotal: 31 minutes** for 12 sources (≈2.6 min/source).

## Per-employer / per-lead review (after collection)

| work item | count | minutes | method |
|---|---|---|---|
| Employer spot-review of the collected set | 24 employers | 9 | inspected identity, domain, evidence URL and links in `reports/discovery/employers.json`; checked that no employer was fabricated and that source-brand hosts never became employer domains |
| ATS-link triage (cohort candidates) | 43 employers | 6 | checked that the lead's links point at the employer's own board (7 families) for later board resolution |
| Duplicate/merge audit | 36 multi-signal employers | 5 | verified multi-signal employers collapsed to one identity and that distinct employers (NYC agencies, shared-host pairs) stayed distinct |
| Rejected-lead audit | 0 rejected | 1 | confirmed zero rejections in the real run and that the gates (not luck) kept gated sources out (`fetches` count = 10 for 6 cleared sources) |

**Employer/lead review subtotal: 21 minutes** over 103 reviewed employer rows
(≈0.20 min/employer). Bulk curation of the 48-entry cohort is NOT in this number —
it belongs to the cohort feature's own review log.

## Per-board review (board resolution + approval receipts, `board-resolution-manifest-validator`)

| work item | count | minutes | method |
|---|---|---|---|
| Board binding + employer-domain verification | 9 candidate boards | 22 | fetched each candidate's board payload/page (greenhouse `boards-api … /v1/boards/<id>`, ashby `api.ashbyhq.com/posting-api/job-board/<id>`, lever/recruitee/workable equivalents) and the employer's own site title, to prove the board really belongs to that employer |
| ATS-host policy review (robots + terms) | 4 hosts (ashby, greenhouse, lever, recruitee) | 12 | read each host's `robots.txt` and terms page; recorded `robots_url`/`terms_url` per approved entry; decided the conservative `redistribution` scope (no republication right stated) |
| US-eligible yield review | 9 candidate boards | 8 | read the posting locations: `rai` is Zurich-only (no US-eligible yield → left pending, not approved), `seeq` had no committable sector evidence, the other 7 carry US/remote rows |
| Approval-record write-up | 7 approved boards | 10 | wrote `manifest/reviews.json` (permission block, redistribution, rate_limit, sector + basis, evidence[], notes) and re-ran the build/validate loop |

**Board review subtotal: 52 minutes** over 9 candidate boards (≈5.8 min/board,
7 approvals). ≈45 HTTP GETs for the pass (board payload, board page, employer
site, robots, terms per candidate) — all single-page, paced, robots-checked.

## Totals

- Source permission review: **31 min** (12 sources).
- Employer/lead review: **21 min** (103 reviewed rows of 438 collected employers).
- Board review: **52 min** (9 candidate boards, 7 approvals).
- Pipeline implementation + verification time is engineering time, not review
  time, and is excluded from the cost-per-employer figure.
- Requests: 10 HTTP GETs for the cycle (6 cleared sources; 4 gated sources were
  never fetched). Requests-per-reviewed-employer ≈ 0.10. The board-review pass
  adds ≈45 GETs for 9 boards (≈5 per board).

## Cohort curation review (`cohort-48-curation`) — NOT captured as wall-clock minutes

The curation session did the review work for the 39-entry cohort but did **not**
record wall-clock minutes per employer, so no measured figure exists for this
leg. This is stated here so M3's cost-per-employer report does not assume one
exists (VAL-CYC-029 requires minutes *actually* spent — do not invent them).

What IS recorded, and verifiable from the artifacts:

- 32 reviewed selections with their verification records
  (`reports/discovery/cohort-selection.json`), on top of the 7 approvals the
  board-resolution pass above already measured;
- the bounded probe passes (`cohort-research.json` 142 seeds → 125 candidates →
  104 verified; `structured-probe-pass.json` 164 seeds → 25 candidates;
  `personio-probe.json` 6 boards);
- three identity corrections recorded with their evidence;
- 39 reviewer records in `manifest/reviews.json`.

Measured basis if M3 needs a reconstruction: the board-resolution pass measured
≈5.8 min/board for binding + robots/terms policy + US-yield review using the same
method; a 32-board curation pass at that rate is ≈185 min. Any use of that figure
in the D5 report must be **disclosed as a reconstruction**, not presented as
measured operator time.

## M3 real cycles — cycle-1 ops + promotions review (`real-cycle-1`, 2026-09-24)

Real wall-clock operator minutes for the M3 cycle-1 work. Capture method: session
timestamps (cycle launched 05:55Z, run receipt `completed_at` 06:31Z, evidence
assembled ~06:50Z); the run was polled for progress, and the promotion-leg
analysis was prepared during the run, so the two rows below do not double-count.

| work item | minutes | method |
|---|---|---|
| Cycle-1 launch + live monitoring (39 boards, remote driver) | 36 | wall-clock of the run (05:55:21Z → 06:31:14Z), polled for progress; promotion-script analysis done inside this window |
| Receipt verification + replay no-op proof + promotion-leg review + evidence assembly | 19 | 06:31Z → ~06:50Z: remote before/after snapshots, the same-key replay re-runs, the promotion dry run + apply, artifact capture |

**Cycle-1 ops subtotal: 55 minutes** over 39 attempted employers
(≈1.4 min/employer). This is cycle-level ops time: if the D5 report splits it per
employer it MUST disclose that the split is uniform, not per-employer stopwatch
time. Gate runs and commit work are engineering/verification time and stay
excluded per this log's existing rule. Cycle 2 and the D5 report have their own
minutes and must be logged live.

## M3 real cycles — cycle-2 ops + prove-or-retire review (`real-cycle-2-prove-retire`, 2026-09-24)

Real wall-clock operator minutes for the cycle-2 work, logged live during the
activity (this session's own timestamps; the run was polled every ~5 minutes).
The two rows do not double-count: the pre-cycle baselines, the conservation
checkpoint and the evidence-command prep were done inside the monitoring window.

| work item | minutes | method |
|---|---|---|
| Cycle-2 launch + live monitoring (39 boards, remote driver) | 35 | wall-clock 07:04:54Z (baseline capture) → 07:39:47Z (run receipt `completed_at`): pre/post baseline queries, conservation checkpoint, ~5-min polls of `board_runs` count + stderr tail |
| Prove-or-retire per-entry review (7 entries) + freshness/D4/guard evidence assembly | 10 | 07:39:47Z → ~07:50Z: per-entry verdicts from the cycle-2 receipts + accepted snapshots (cycle-1 receipts as the cross-cycle leg), the c1→c2 freshness table (37 boards + 3 job samples), the remote D4 queries, the live coverage cross-check, artifact capture + README |

**Cycle-2 ops subtotal: 45 minutes** over 39 attempted employers (≈1.15
min/employer; cycle-level ops time, same uniform-split disclosure rule as cycle
1). Gate runs and commit work remain excluded engineering/verification time.
The D5 report has its own minutes and must log them live.

## M3 D5 report — evidence collection + report build (`cycle-report-d5`, 2026-09-24)

Real wall-clock operator minutes for the D5 evidence/report work, logged live
during the activity. Capture method: session timestamps — the first evidence
command (`reports/d5/live-bytes-page.txt` header) to the report freeze.

| work item | minutes | method |
|---|---|---|
| D5 evidence collection + report build | 25.22 | wall-clock 2026-09-24T08:02:41Z → 08:27:54Z: live bytes/page + coverage captures, the D1 breakdown/count/receipt queries, the oh-shi read-only registry + corpus checks, refresh-age computation, cost-table assembly, the live VAL-CROSS-006 battery, and writing `reports/d5-report.md` + `docs/runbook.md` |

**D5 report-build subtotal: 25.22 minutes** over 39 verified employers
(≈0.65 min/employer — cycle-level/feature-level time, uniform-split disclosure
rule applies, not per-employer stopwatch time). The per-employer cost table in
`reports/d5-report.md` §6 uses this rate; the post-report finalization + commit +
deploy + live-verification window is logged below as its own row (and is
therefore NOT part of the per-employer table).

| work item | minutes | method |
|---|---|---|
| D5 report finalization + commit + deploy + live cross-check | 4.1 | wall-clock 2026-09-24T08:27:54Z → 08:32Z: report table assembly and final edits, commit A (`8050392`), the post-report deploy from that commit, the post-deploy VAL-CROSS-006 battery (`reports/d5/live-crosscheck-post-deploy.txt`), and this evidence commit; the final identity re-deploy + `deployed_sha == HEAD` check follow immediately and are recorded in the feature handoff |

**D5 finalization subtotal: 4.1 minutes** (not in the per-employer table — the
table's D5 component is the 25.22-minute evidence/report-build window above).
All D5 minutes are feature-level and would split uniformly per employer if
attributed (same disclosure rule).
