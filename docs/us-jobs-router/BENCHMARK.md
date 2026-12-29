# Benchmark: is the router considerably better?

Frozen before the build once independent review passes. Changing it later needs a dated note and a fresh run.

## Who and what
- 24 fictional people: 12 tuning (`evals/personas/`), 12 held out and kept outside this repository until the final
  test. Builders must not open the held-out set.
- At least half are not office or tech workers. At least half give a plain request and no resume.
- Four ways of searching: **plain** agent with its normal web tools; **skill** only; **router** (skill + MCP);
  **Workfinds** MCP with the same agent.
- Same model, prompt, 10-minute limit and day for all four. Run on Claude first, then repeat on Pi and OpenCode.
- Each agent returns at most 10 jobs with links.

## What counts
A **good job** passes all four checks:
1. Open: the checker opens the employer or source page itself within 2 hours. Unclear is not a pass.
2. Meets every must-have that the posting lets us judge; silence is noted, a conflict fails.
3. Recent: posted within 14 days by the source's own posting date.
4. Distinct: not the same opening twice.
Suitability is judged blind: the judge sees the person and the jobs, not which way found them, and is a
different model family from the searching agent. A second judge repeats 20% and disagreements are reported.

## The bar, on the 12 held-out people
| Measure | Router must reach |
|---|---|
| Good jobs per person, median | at least 2x plain, and at least 1.25x the better of skill and Workfinds |
| People for whom it beats plain | at least 9 of 12 |
| Closed jobs shown as open | at most 2% |
| Good jobs under a title the person did not name | at least 25% of its good jobs |
| Good jobs posted within 48 hours | more than plain |
| Personal details sent to any server | none |
| Says where it could not look | every answer |
Report every measure, including failures. If only the skill clears the bar over plain, publish only the skill.
