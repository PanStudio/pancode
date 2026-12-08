---
name: deep-research
description: "Runs structured research from decision framing and pre-registered criteria through source vetting, four-cell failure checks, competing explanations, and switching values. Not for benchmarks or measurements; use experiment-protocol. Not for diagnosing a failing result; use scientific-debugging. Not for arXiv paper lookup or comparison; use arxiv-literature. Not for drafting a report or deck from settled findings; use report-writing."
triggers:
  - run deep research on
  - investigate this question thoroughly
  - evaluate these sources and tradeoffs
  - test alternative explanations for
  - find the switching value for this decision
version: 0.1.0
license: LicenseRef-PanCode-1.0
allowed-tools:
  - read
  - grep
  - find
  - ls
  - code_nav
  - git
  - data
  - web_read
  - web_fetch
  - gateway
  - context
  - decide
  - limitation
  - dispatch
  - monitor
  - ask_user
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/research/deep-research
  audit: pass
  model-size: large
  agents:
    - researcher
    - oracle
---

# Deep Research

Work a research question from the decision it feeds to the threshold that would
flip the conclusion. Run the eight phases in order.

## Arguments and limits

```text
/skill deep-research <question, decision, or source paths and URLs>
```

There is no operator in a headless run without an `--answers` file: `ask_user`
is not registered, so calling it returns an unregistered-tool error. When the
decision, audience or criteria are unstated, record the sharpest defensible
reading as an explicit assumption and complete all eight phases.

The phases are the plan, so do not open a task list: `tasks`, `bash`, `write`,
`edit` and `artifact` sit outside this skill's surface and are refused. Return
findings in the reply, and load `report-writing` through `context` when the
user wants a report or deck.

PanCode has no web search: `web_read` is `web_fetch` restricted to GET on an
exact URL. This skill reaches workspace files (`read`, `grep`, `find`, `ls`,
`code_nav`, `git`), local datasets (`data`), URLs the user gave or a retrieved
document links (`web_read`, `web_fetch`), and the read-only `researcher` and
`oracle` workers under the same limit. Record anything else, such as discovery
of unknown URLs, paywalled pages or a missing citation index, with
`limitation`, never from memory. When such a gap could flip the decision, ask
the user for the exact URL or an exported record.

## Phase 1: Frame the decision

Establish who uses the result, what decision it feeds, why now, and why the
obvious answer is not already in place: missing facts, an untested assumption
or a real constraint. Check local context with `read`, `grep`, `code_nav` and
`git` first; if the decision or audience is still open in a live session, call
`ask_user` once.
Exit: audience, decision, trigger and blocker in four lines.

## Phase 2: State the question and its tension

Turn the topic into a question with at least two plausible answers that needs
independent analysis rather than a digest of existing articles. Anchor it on a
tension: sources that disagree (find what explains the split), a pattern with
no verified cause, or an accepted rule nobody measured under these conditions.
Route out when a narrower skill owns the work: `experiment-protocol` for a
measurement or benchmark, `scientific-debugging` for a wrong or slow result,
`arxiv-literature` for paper lookup or comparison.
Exit: one central question naming the tension and the competing answers.

## Phase 3: Rank sub-questions

Break the question into sub-questions and score each on how much its answer
could move the recommendation and how much the user can change the underlying
factor. Keep the few with high impact. Cut one whose perfect answer would leave
the recommendation unchanged, with a one-line reason. For a high-impact factor
the user cannot change, bound it with a switching value in Phase 8 instead of
researching how to change it.
Exit: a ranked keep list and a cut list.

## Phase 4: Lock the method before results

Before reading outcome data or judging sources, record with `decide` (or in the
reply before Phase 5): which cases and time window qualify, each metric's exact
definition, what happens to missing data (never drop an awkward row silently),
and which observation favors each competing answer. When a flaw forces a later
change, record what changed, why, and the answer under both the old and the new
rule.
Exit: criteria and decision rules recorded before any outcome is read.

## Phase 5: Gather and vet sources

Read references/sources.md, then move from secondary summaries to primary
evidence: raw data through `data`, code, specifications and original records
through `web_read` or `web_fetch`. Check every unfamiliar source from outside
before reading its body. Trace each claim to its origin, so ten copies of one
study, or two workers given one briefing, count once. From a strong primary
source, follow its references back and, where an index or link graph exists,
its citations forward; load `arxiv-literature` through `context` for academic
citations. Dispatch `researcher` with exact URLs or paths when the reading would
crowd this context, and record each unreachable source with `limitation`.
Exit: a source ledger for each kept sub-question, with its gaps.

## Phase 6: Check all four outcome cells

Before treating a trait as the explanation, count four groups: trait present
and succeeded, present and failed, absent and succeeded, absent and failed. Use
`data` (`op="stats"` with `where` and `group_by`) on tabular records, or tabulate
the cases by hand. When the failures or controls are not reachable, leave those
cells empty, mark the attribution unproven and record the gap with
`limitation`.
Exit: a four-cell count, or the named missing cells, for every claimed pattern.

## Phase 7: Test the strongest alternative

For each key finding, build the strongest competing explanation (a confounder,
selection of survivors, reverse cause, a different sample, or a measurement
artifact) and test it as hard as the main claim. When `dispatch` is available,
send `oracle` the briefing in references/falsification-and-verdict.md;
otherwise test the rival yourself against the primary sources.
Exit: the strongest alternative for each finding, with what ruled it out or why
it stands.

## Phase 8: Switching values and conclusion

State the recommendation and, for each assumption it rests on, the switching
value: the threshold or observation where another option wins, and how far the
current evidence sits from it. Use the table in
references/falsification-and-verdict.md. Keep observed facts, inferences and
`limitation` gaps apart.
Exit: the recommendation, its switching values and every unverified gap.
