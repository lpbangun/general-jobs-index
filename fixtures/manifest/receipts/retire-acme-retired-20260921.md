# Retirement receipt — acme-retired (fixture)

- **Entry:** Acme Retired (`acme-retired.test`), provider `lever`, board_id `acme-retired`
- **Decision:** retired — the board's host moved behind a consent wall and the
  reviewed access mode no longer permits collection; the entry stays listed
  (never silently absent).
- **Date:** 2026-09-21
- **Reviewer:** fixture-reviewer (offline fixture)
- **Evidence:** `https://jobs.lever.co/acme-retired` answered HTTP 403 to the
  index user agent on 2026-09-21; the prior `public_page` receipt was replaced
  with `awaiting_permission` before retirement.
