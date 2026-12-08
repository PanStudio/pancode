# Four-cell checks, competing explanations, and switching values

Consult this reference during Phases 6 through 8 before stating a causal claim
or final recommendation.

## Phase 6: The four-cell matrix

Observing a shared trait among successes (or among failures) proves nothing on
its own. Fill all four cells before claiming that a trait drives an outcome:

| | Outcome present (succeeded / failed) | Outcome absent (control) |
|---|---|---|
| **Trait present** | Count and cite cases | Count and cite cases |
| **Trait absent** | Count and cite cases | Count and cite cases |

For local CSV, TSV, JSONL, Parquet, or SQLite files, pass `group_by` and
`where` to `data` (`op="stats"`) to compute all four counts instead of
eyeballing sample rows. If only published successes are visible with no failure
cohort, leave the missing cells empty rather than inferring them.

## Phase 7: Testing the strongest alternative

Spend equal rigor trying to break your leading conclusion. Check five common
rivals:

1. **Confounder.** A third variable drives both the trait and the outcome
   (team size, traffic mix, hardware tier, or release age).
2. **Selection bias.** Only survivors, noisy incidents, or willing respondents
   entered the sample.
3. **Reverse causality.** The outcome triggered the trait rather than the trait
   causing the outcome.
4. **Sample fragility.** The effect vanishes on a different slice, date range,
   or repo subset.
5. **Measurement artifact.** A metric definition, unit mismatch, or missing-data
   filter produced the gap.

### Dispatching `oracle` for an independent challenge

When `dispatch` is available, send `oracle` a self-contained briefing:
- the locked Phase 4 criteria and any logged deviations;
- the leading conclusion and its supporting origin ids;
- the four-cell counts or missing-cell gaps;
- the strongest competing explanation you identified, asking `oracle` to mount
  the strongest objection supported by the evidence and name what would reverse
  its verdict.

Do not pass leading praise for your conclusion in the briefing. Treat an
unanswered objection from `oracle` as an open risk in Phase 8.

## Phase 8: Switching values

For every assumption that supports the recommendation, compute or bound its
switching value: the point where an alternative choice becomes better.

| Assumption | Current estimate and basis | Switching value | Margin / likelihood | What to monitor |
|---|---|---|---|---|

A qualitative decision still has a switching condition (for example, "if the
upstream library drops Node 22 support before Q3, move to option B"). Name the
observable trigger so the reader can re-check later without repeating the study.

## Red flags

- Inspecting outcomes in Phase 5 before locking criteria in Phase 4.
- Counting repeated citations of one study or two identically briefed workers
  as independent confirmations.
- Claiming a pattern explains success or failure without checking control cases.
- Dismissing an alternative explanation without citing evidence that rules it out.
- Closing with a recommendation that names no switching value or omits gaps
  caused by the lack of web search.
- Opening `tasks` or calling `bash`/`write`/`artifact` (all sit outside this
  skill's tool surface).
