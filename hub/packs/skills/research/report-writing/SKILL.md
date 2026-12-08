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

Turn settled findings, notes or a rough draft into a report, memo, visual
summary or slide deck. Hold the document to the rules of the Voice section in
your system prompt, with the document's reader in place of the operator. This
skill adds only what a document needs beyond a reply. Where the project has its
own document conventions, they hold. Your replies in chat keep the Voice
unchanged.

## Arguments and limits

```text
/skill report-writing <findings, draft path, or audience and format>
```

There is no operator in a headless run without an `--answers` file: `ask_user`
is not registered, so calling it returns an unregistered-tool error. When the
audience, format or length is unstated, record the sharpest defensible choice
as an explicit assumption and complete all five phases.

The phases are the plan; skip opening a task list. `bash`, `web_read` and
`web_fetch` sit outside this skill's surface and are refused. Return the text
in the reply; write a file with `write` or `edit`, or a terminal document with
`artifact`, only when the user asks for one or names a path.

## Phase 1: Reader, stakes and thesis

Name one reader by role and moment, and write three lines: what they already
hold, what in that picture is stale or wrong, and what they need to act. State
what is at stake for them now and the one thesis the document argues. Check the
local sources (`read`, `grep`, `code_nav`, `git`, `data`) first; if the reader
or format is still open in a live session, call `ask_user` once. When a key
claim has no evidence, name the gap before drafting; if it needs further
research, finish here and name `deep-research` for the operator or a new turn
to activate.
Exit: reader, gap, stakes, format and thesis.

## Phase 2: Open on the stakes

The opening carries the context, the stakes and the thesis, and leads with a
fact, number, scene or claim, never a definition of the topic or a statement of
intent. Move each piece of background next to the finding it explains.
Exit: an opening that states the stakes and the thesis, with background moved
down.

## Phase 3: Claim, evidence, what it shows

Build each substantive paragraph as a claim, the evidence you checked with
`read`, `grep`, `data` or `git`, and what that evidence shows for the thesis.
Open each sentence on something the reader already has from the one before,
then add the new point; references/argument-and-flow.md shows a broken and a
repaired pair. Record a missing fact with `limitation` instead of writing
around it.
Exit: every body paragraph has its evidence and its implication.

## Phase 4: Visuals and slides

Title every figure, table and slide with the finding, not the variables:
"Throughput plateaus past 8 workers because flushes saturate the disk (n=20)",
not "Throughput vs worker count". Read in sequence, the titles alone carry the
argument. A slide holds one idea; split one that asks for two conclusions. When
the data has several patterns that different readers care about, guide the
reader through the two to four findings that drive the decision first,
explaining how to read each chart, then say what remains open and offer
per-segment tables or filters for their own exploration.
Exit: finding titles throughout and a guided path before open exploration.

## Phase 5: Rewrite, then deliver

Rewriting moves structure; it does not polish sentences. Find the real thesis,
often buried in the third paragraph or the conclusion, and move it to the
opening. Cut the passage written to impress. Ask of each paragraph whether it
could be pasted unchanged into someone else's report on the topic, and cut it
to what only this work has: the measurement, the failure case, the
counterargument, the changed mind. If little survives, report a content gap
instead of polishing. After cutting, restore the concrete example or number
that made the draft alive, and break up any three sentences in a row built the
same way.

Then cross-check every number, path and threshold against its source with
`read` or `data`. Check an HTML report or deck with
`verify(check="frontend", path=<file>)`, and list each remaining `limitation`.
Exit: the document in the requested form, its figures checked against source.
