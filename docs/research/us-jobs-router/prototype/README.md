# Prototype measurements, 2026-12-29

Throwaway code that tested the index layout. It is evidence, not the product.
- Input: Stapply `all.parquet` fetched 2026-12-29 (newest fetch time 2026-12-28 14:28 UTC), filtered to 1,135,858 US rows from the last 30 days
  without SmartRecruiters, plus the Census 2024 place gazetteer.
- Computer: AMD EPYC Processor (with IBPB), 8 threads; Node v22.23.2; Python with DuckDB and NumPy.
- Build: `python -I build.py us.parquet gaz.zip out`: 41 s, 7,173 files, 328 MB, largest file 0.97 MB.
- Query: `node query.mjs out CASE`, new process each time, file reading excluded, 3 runs each.

| Case | Matches | Reads | First call ms | Later calls, median ms |
|---|---|---|---|---|
| Six two-word titles, CA+TX+REMOTE, 30 days | 13,759 | 29 | 12.2-13.0 | 2.2-2.5 |
| Six one-word titles, CA+TX+FL, 30 days | 96,015 | 35 | 13.9-15.3 | 4.5-5.7 |
| Three warehouse titles within 25 miles of Columbus OH, 14 days | 60 | 18 | 2.1-2.7 | 0.3-0.4 |
| Three design titles, IL+REMOTE, 14 days | 39 | 18 | 1.9-2.2 | 0.4-0.5 |

Not covered: workerd or Cloudflare CPU, grouping, the employer cap and employer files.
