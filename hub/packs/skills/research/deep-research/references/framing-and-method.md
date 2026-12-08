# Framing, prioritization, and pre-registered method

Consult this reference during Phases 1 through 4 when scoping an open research
request or recording methodological criteria before Phase 5.

## Phase 1: Why the problem is still unsolved

Before searching or reading widely, check which of three blockers kept the
operator from settling the question already:

1. **Missing facts.** Concrete numbers, records, or primary sources have not
   been pulled together yet.
2. **Untested assumption.** The team assumes a constraint, cost, or behavior
   holds without checking primary evidence.
3. **Practical constraint.** The obvious answer breaks a budget, latency,
   policy, compatibility, or staffing limit.

## Phase 2: Finding a real tension

A topic ("overview of vector indexes") produces a survey, not a decision.
Convert it into a question anchored on one of three tensions:

- **Conflict.** Two credible sources or measurements disagree; find what
  explains the split (workload, metric definition, sample, or version).
- **Anomaly.** An observed pattern in local data or code has no verified cause.
- **Unexamined consensus.** A standard rule of thumb is repeated everywhere
  without primary measurements under the operator's conditions.

## Phase 3: Impact-by-leverage triage

Score every candidate sub-question on two axes (High / Low):

| Decision impact | Operator leverage | Action |
|---|---|---|
| High | High | Investigate first; allocate most tool budget here. |
| High | Low | Bound the risk (switching value or contingency), do not try to optimize what you cannot change. |
| Low | High | Cut unless cheap to verify from files already open. |
| Low | Low | Drop immediately and list under cut sub-questions. |

A sub-question stays on the cut list if even a perfect answer leaves the final
recommendation unchanged.

## Phase 4: Method lock checklist

Record these five items with `decide` (or in your reply) before inspecting
outcome data:

1. **Population and window.** Which cases, releases, commits, or dates qualify,
   and what excludes an entry.
2. **Metric definitions.** Exact formulas, units, denominators, and tolerance
   or aggregation rules.
3. **Missing-data rule.** Whether missing entries stay uncounted, get flagged
   as `limitation`, or invalidate a comparison; never drop awkward rows silently.
4. **Decision rule.** What observed pattern favors each competing answer.
5. **Deviation log.** If Phase 5 or 6 exposes a flaw in the locked criteria,
   record three fields next to the finding: what changed, why the original rule
   failed, and how the answer differs under both rules.
