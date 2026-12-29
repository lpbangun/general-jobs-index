# What Treg and Monid teach us about job search

Checked 2026-12-29 through their free catalog calls, plus one free `/jobs/plan` run with an invented request. No paid call.

## What they are
Neither runs a free job search of its own. Both are paid catalogs in front of other suppliers.
- **Treg** lists 40 job tools and one routed tool, `treg.companies.jobs.search`, that picks among 8 suppliers ($0.000016 to $0.04 per hit). A
  few LinkedIn, Indeed, Glassdoor and remote-board tools have a small daily free allowance (30 to 200 calls), shown as paused when checked.
- **Monid** lists each supplier separately: JobsPipe, Crustdata, Litescrape, Indeed, Wellfound, Built In and more. No job listing tool is tagged free.
  JobsPipe's planning and counting steps are free (planning: 20 a day).
Both need an account, and several suppliers scrape LinkedIn or Indeed. So neither can sit behind a free public router.

## What we copy, at no cost
| Their idea | Evidence | In our build |
|---|---|---|
| JobsPipe `max_per_company` | Our data, newest 25 Ohio nursing jobs: 19 from one employer. At most 3 each: 15 employers instead of 6 | `max_per_employer`, default 3 |
| MobiusEngine keeps postings that do not state a type; JobsPipe drops them unless asked (about 27% unstated) | Ours: 23-59% unstated in 7 test searches | Keep and label them; `type_strict` to drop |
| JobsPipe plans a narrow and a wide search, and says what no filter can check | See below | The skill does this in the user's agent, so we pay for no model |
| Monid and Treg put the next useful call in each answer | Both catalogs | `next_step` in every answer |
| Treg names filters a supplier ignored | `_treg.ignored_filters` | `filters_not_applied` |

## Where we should do better
- **Neighbouring titles.** Asked for a journeyman electrician who can no longer climb ladders, JobsPipe's planner added "Lineman", a climbing job,
  and missed estimator, inspector and controls work. Our skill must check each added title against the must-haves.
- **Fit.** Treg users rated these job tools "useful" 39-69% of the time and "partly" 19-50%. Finding rows is not the hard part; suitable rows are.
- **Liveness.** JobsPipe warns its last-seen date does not prove a posting is open. We check the posting itself.

## Not copied
Predicted "ghost job" scores, inferred skills and model-judged matching: they need a model or guesswork. Applicant counts: JobsPipe has them only from
LinkedIn (as a rough badge) and CV-Library. Agency flags: 0-2% of rows looked like agencies by name in our 7 searches, so the agent can judge.
A person who already has a Treg or Monid account can still let their own agent use it; the skill will not need or suggest paid calls.
