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
flip the conclusion. Run the eight phases below in order; do not inspect
outcomes before locking the criteria that judge them.

## Arguments and limits

```text
/skill deep-research <question, decision, or source paths and URLs>
```

There is no operator in a headless run without an `--answers` file: `ask_user`
is not registered, so calling it returns an unregistered-tool error. When the
decision, audience, or criteria are unstated, record the sharpest defensible
reading as an explicit assumption and complete all eight phases; never stall.

The eight phases are the plan; do not open a task list (`tasks` is outside this
skill's tool surface and is refused). `bash`, `write`, `edit`, and `artifact`
are also outside this surface: return findings inline in chat, or load
`report-writing` via `context` when the user asks to write a report file.

**Retrieval boundary (no web search).** PanCode has no general web search:
`web_read` is `web_fetch` restricted to GET on exact URLs. This skill reaches
workspace files (`read`, `grep`, `find`, `ls`, `code_nav`, `git`), local
datasets (`data`), exact URLs given by the user or linked from retrieved
documents (`web_read`, `web_fetch`), and read-only workers (`researcher`,
`oracle`) under the same boundary. Anything needing open web discovery or an
absent citation index goes to `limitation`; never fill it from memory.

## Phase 1: Frame the decision

Establish who uses the result, what decision it feeds, why now, and why the
obvious solution is not already in place (missing facts, untested assumption,
or real constraint). Check local context with `read`, `grep`, `code_nav`, and
`git` before asking. If the decision or audience stays open in a live session,
call `ask_user` once; headlessly, record an explicit assumption and continue.
Exit: audience, decision, trigger, and blocker stated in four lines.

## Phase 2: State the question and tension

Turn the topic into a question with at least two plausible answers that needs
independent analysis, not a digest of five articles. Name the tension:
conflicting sources, an unexplained pattern, or an accepted claim that data
challenges. Route out here when a narrower skill owns the work:
`experiment-protocol` for measurements or benchmarks, `scientific-debugging`
for wrong or slow results, `arxiv-literature` for paper lookup or comparison.
Exit: one central question naming the tension and competing answers.

## Phase 3: Rank sub-questions

Break the central question into sub-questions. Score each on decision impact
and the operator's leverage over that factor. Keep the few whose answers can
change the recommendation; cut the rest with one-line reasons. When framing or
ranking needs structure, read references/framing-and-method.md.
Exit: prioritized keep list and explicit cut list.

## Phase 4: Lock the method before results

Before examining outcome data or judging sources, set inclusion and exclusion
criteria, time window, metric definitions, missing-data handling, and what
evidence settles each sub-question. Record these commitments with `decide`
(or print them in your reply before Phase 5). If a flaw forces a later change,
log what changed, why, and how it shifted the result.
Exit: criteria and verdict rules recorded before any outcome is read.

## Phase 5: Gather and vet sources

Read references/sources.md before fetching or dispatching. Move from secondary
summaries to primary evidence (raw data via `data`, code, specs, original
records via `web_read` or `web_fetch`). Vet every unfamiliar source from
outside first (lateral reading) before reading its body. Trace claims to their
origin so ten copies or two workers with one briefing count once. From strong
primary sources, trace references backward and, where an index or link graph
exists, citations forward; for academic citations, load `arxiv-literature` via
`context`. Dispatch `researcher` with bounded URLs or paths when broad reading
would crowd main context. Log unreachable sources with `limitation`.
Exit: source ledger per sub-question with origin id, tier, lateral check, and gaps.

## Phase 6: Check all four outcome cells

Before treating a trait as explanatory, inspect four groups: trait present and
succeeded, trait present and failed, trait absent and succeeded, trait absent
and failed. Count cells with `data` (`stats` or `select`) on tabular records,
or tabulate local cases directly. When failures or controls are absent from
reachable sources, mark attribution unproven and record the gap with `limitation`.
Exit: four-cell table (or missing-cell gap) for every claimed pattern.

## Phase 7: Test the strongest alternative

For every key finding, build the strongest competing explanation (confounder,
selection bias, reverse cause, different sample, or measurement artifact) and
test it with the same effort spent on the main claim. When `dispatch` is
available, send `oracle` the locked criteria, findings, and competing cause for
an independent challenge; otherwise test it directly against primary sources.
When building challenges or switching values, read references/falsification-and-verdict.md.
Exit: strongest alternative per finding, with what ruled it out or why it stands.

## Phase 8: Switching values and conclusion

State the recommendation and the switching value for each assumption it
depends on: the exact threshold or observation where another option wins, and
how close current evidence sits to that line. Separate observed facts,
inferences, and `limitation` gaps. If the user asks for a finished report or
slide deck from these findings, load `report-writing` via `context`.
Exit: recommendation, switching-value table, and all unverified gaps named.
