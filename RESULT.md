Staged feed-enumeration repair — implementation result

Scope

Implemented in this isolated worktree only. No commit, push, dependency install, live collection, database, manifest, scheduler, deployment, credential, profile, or production change was made. The pre-existing untracked node_modules symlink was left untouched.

Changed

- Added src/discovery/staged-feed-collection.ts with validated-manifest admission, approved public_page-only selection, explicit offline/live behavior, bounded request/byte/deadline configuration, shared host pacing, robots checks, strict URL/redirect guards, SmartRecruiters list/detail scope checks, incremental receipts and metadata-only output.
- Added manifest/validate.d.mts for the existing complete manifest validator API.
- Added tests/staged-feed-collection.test.ts with fake-fetch coverage for full feeds, geography accounting, review-state gates, partial results, request caps, SmartRecruiters pagination/detail caps, host pacing/429, URL/redirect denial, output collisions, CLI offline defaults, and metadata-only output.
- Added the discovery:staged package script.

Verification actually run

- PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm run typecheck — passed before the final follow-up edits to the request wrapper.
- PATH=/home/logani/.nvm/versions/node/v22.23.2/bin:$PATH pnpm exec tsx --test tests/staged-feed-collection.test.ts — 11 passed, 1 failed. The failure was the host-pacing test's independent fake clocks; the test harness was corrected afterward, but the targeted suite was not rerun.

Not run

- Final typecheck and targeted suite after the last source/test edits.
- lint, eval, manifest validation, build, and full test suite.
- Any live run; the parent should run the authorized cohort only after the independent verification gates pass.

Known gaps and verification blockers

- This result is not a verified-ready live collector: the final edits have not been rechecked by typecheck or tests, and the remaining project gates have not run.
- The collector intentionally skips structured career pages because they are crawls, not bounded feed inventories under this staged feed scope.
- Novel-unapproved feed candidates are not an input to this slice; the summary records their count as null/not measured, never as zero or net-new discovery.
- Strict geography is deliberately more conservative than legacy isUsEligible. It records raw list-row identities separately and labels global/bare remote rows unknown; adapter-level normalization may still discard non-US rows before normalized output.
- DNS-name resolution is not pinned to public IPs; URL guards reject literal local/private IPs, local hostnames/suffixes, forbidden-fixture hosts, and unsafe authorities. This must be reviewed independently before any live request.
