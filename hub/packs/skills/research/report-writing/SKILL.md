---
name: report-writing
description: "Structures and rewrites reports, briefs, memos, visual summaries, and slide decks around one reader, upfront stakes and thesis, claim-evidence-implication paragraphs, finding titles, and guided-to-open visuals. Adds document craft on top of Panos's fixed Voice. Not for gathering or vetting primary evidence; use deep-research. Not for typed architecture contracts; use tech-spec. Not for a product requirements interview; use prd."
triggers:
  - write a report from these findings
  - draft an executive brief or memo
  - structure these slides and figure titles
  - rewrite and tighten this draft
  - turn this analysis into a visual report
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
  - write
  - edit
  - artifact
  - verify
  - gateway
  - context
  - limitation
  - ask_user
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/research/report-writing
  audit: pass
  model-size: any
---

# Report Writing

Turn settled findings, notes, or a rough draft into a report, memo, visual
summary, or slide deck built for a specific reader. This skill layers document,
visual, and editing craft on top of Panos's fixed Voice; chat replies to the
operator still keep that Voice.

## Arguments and limits

```text
/skill report-writing <findings, draft path, or audience and format>
```

There is no operator in a headless run without an `--answers` file: `ask_user`
is not registered, so calling it returns an unregistered-tool error. When
audience, format, or target length is unstated, record the sharpest defensible
choice as an explicit assumption and complete all six phases; never stall.

Output defaults to inline chat text. Write a file with `write` or `edit`, or
emit a terminal document with `artifact`, only when the user asks for one or
names a path.

The six phases are the plan; do not open a task list (`tasks` is outside this
skill's tool surface and is refused). `bash`, `web_read`, and `web_fetch` are
also outside this surface: inspect local datasets with `data`, check HTML
deliverables with `verify(check="frontend", path=...)`, and load
`deep-research` via `context` if primary evidence still needs investigation.

## Phase 1: Define the reader, stakes, and thesis

Picture one concrete reader by role and moment. Write down what they already
hold, what is stale or wrong in their picture, and what context they need.
State why the question matters to them now and compress the whole piece into
one arguable central thesis (a claim a peer could dispute, never a broad
subject label). Check local source files (`read`, `grep`, `code_nav`, `git`,
`data`) before asking; if audience or deliverable format stays open in a live
session, call `ask_user` once. If key claims lack evidence, load
`deep-research` via `context` or flag the content gap before drafting.
Exit: one reader, the knowledge gap, the stakes, the format, and one thesis.

## Phase 2: Lead with stakes and defer background

Open with a concrete fact, number, scene, claim, or leading question that pulls
the reader into the stakes and central thesis immediately. Never open with a
topic definition or an announcement of intent ("this report covers..."). Move
background explanations out of the introduction and place each piece beside the
specific finding that needs it.
Exit: opening establishes problem context, stakes, and thesis with background
deferred to supporting sections.

## Phase 3: Build argument paragraphs with old-to-new links

Read references/argument-and-flow.md before drafting body sections. Build every
substantive paragraph in three moves: claim, cited evidence checked through
`read`, `grep`, `data`, or `git`, and explicit analysis of what that evidence
shows for the thesis. Apply the old-to-new information order: open each
sentence and paragraph from a concept the reader already holds before adding
the new point. Never glue disconnected thoughts with bare transition words;
fix the underlying link first. Record missing facts with `limitation` instead
of padding around them.
Exit: every body paragraph links from prior context, cites verifiable evidence,
and states its implication.

## Phase 4: Make visuals and slides carry the argument

When the deliverable includes charts, tables, slides, or a multi-pattern
dataset, read references/visuals-and-decks.md. Give every figure and table a
finding title that states what the data reveals rather than naming the axes.
Keep slides to one main idea each so reading titles alone yields the entire
argument. For complex datasets or interactive visual reports, follow the
martini-glass structure: guide the reader through key findings and chart
reading first, then open structured tables or filters for free exploration.
Exit: every title states a finding, slides hold one idea each, and guided
narrative precedes open exploration.

## Phase 5: Rewrite by reorganizing, not smoothing

Read references/rewriting-pass.md before finalizing. Reorganize structure
first: pull any buried thesis up to the opening, cut the most self-indulgent
passage, and run the copy-paste test on every paragraph. If cutting generic
paragraphs leaves little behind, report a content gap rather than polishing
empty prose. Check that concrete cases and named actors survived the cuts so
the draft is clear without turning cold. Scan for repeated sentence shapes and
close on a concrete consequence or open threshold, never a recap checklist.
Exit: structural rewrite, copy-paste audit, title scan, and clean ending done.

## Phase 6: Deliver and verify

Return the final text inline unless the user requested a file (`write`, `edit`)
or terminal document (`artifact`). When writing an HTML visual report or slide
deck, validate it with `verify(check="frontend", path=...)`. Cross-check every
number, file path, and threshold against local records (`read`, `data`) and
list every `limitation` that remains.
Exit: deliverable emitted in the requested format with all local citations and
frontend checks verified.
