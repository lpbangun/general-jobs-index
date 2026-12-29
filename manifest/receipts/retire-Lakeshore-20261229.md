# Retired: Lakeshore Learning Materials, LLC (`Lakeshore`, smartrecruiters)

- **Decision:** suspend; do not fetch this board.
- **Date:** 2026-12-29
- **Reviewer:** repository owner's instruction, recorded by Claude
- **Evidence checked:** `https://api.smartrecruiters.com/robots.txt`, fetched 2026-12-28T23:53Z (HTTP 200),
  allows only `LinkedInBot` on `/v1/companies/` and has `Disallow: /` for `User-agent: *`. Our adapter
  reads that API host. The original review covered `jobs.smartrecruiters.com`, a different host.
- **To reinstate:** permission from SmartRecruiters, or a changed robots.txt, plus a new review.
