---
name: design-council
description: Convenes several expert perspectives that challenge each other on a design decision with real trade-offs before code is written; quick mode runs a single round. Not for a one-question-at-a-time interrogation of a plan; use plan-interview. Not for splitting implementation across workers; use dispatch directly.
triggers:
  - convene a design council
  - debate this design
  - get multiple expert perspectives
  - weigh the architecture options
  - what would experts say
version: 0.6.7
license: LicenseRef-PanCode-1.0
allowed-tools:
  - dispatch
  - read
  - grep
  - find
  - ls
  - context
  - code_nav
  - ask_user
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/workflow/design-council
  audit: pass
  model-size: large
  agents:
    - scout
    - researcher
    - provenance
---

# Design Council

Run a bounded multi-perspective debate on a real design decision. The council
surfaces the crux of a disagreement before code commits to one side. It is not
a ritual: if experts would agree, do not convene it.

```text
/skill design-council <the decision, its options, and paths to read>
```

**No operator means quick mode, exactly.** In a headless run (in PanCode, no
`ask_user`), Step 1's question gets no answer: run three perspectives and one
round (Positions) plus synthesis. Not four or five perspectives, no Responses
or Convergence round, however contested the topic looks. Earlier runs show a
model will not infer this from prose, so treat 3 and 1 as hard.

**One dispatch per round.** Put all of a round's perspectives in one
`dispatch` call with `tasks` and `mode="parallel"`. If admission denies it for
endpoint or connection capacity, retry the same batch once with
`mode="sequential"`. Never split a round into one-task calls, and never probe
capacity with `dispatch(list:true)` first. Declare scope as
`intent: {read_roots: [...], relevant_paths: [...]}` with repository-relative
paths; an absolute path in task or briefing text is refused. The call's own
result carries every worker's answer, so do not re-read receipts from disk.

The steps are the plan; do not open a task board. This skill never writes:
the synthesis is the reply.

## Step 0. Check the question is contested

Before composing anyone, ask: would credible experts actually disagree on the
answer? If every perspective you can imagine picks the same option and differs
only in caveats, stop here and do not dispatch anything. Say the council is not
needed, give the consensus answer with the caveats attached, and end. Do not
dispatch a round "just to confirm" a consensus call you already reached.

## Step 1. Compose perspectives

Derive perspectives from the topic itself, never from a generic role menu.
On a genuinely contested topic, call `ask_user` once with `mode:
"single_question"` asking whether this should be a quick pass (three
perspectives, one round) or the full debate (up to five perspectives, up to
three rounds). With no operator, the answer is quick mode (above).
In a live session where the user answers, honor the requested depth. Compose
three perspectives by default; go to four or five only in that live full-
debate case, and only when the decision genuinely has that many independent
stances.

Each perspective gets:

- a name and a stance (what it argues for);
- the expertise it argues from;
- the specific thing it must attack in the other positions.

## Step 2. Dispatch each perspective as a read-only worker

The recipe fixes capability; your task prompt supplies the persona. Pick per
perspective from the read-only recipes in the live catalog:

- `scout`: stance grounded in this repository's code.
- `researcher`: stance leaning on external docs, standards, or papers.
- `provenance`: stance arguing from runtime evidence and receipts.
- `oracle`: the strongest challenge to the leading option, held against
  earlier decisions. It runs on the larger `critical` model slot while the
  others run on the cheaper `harness` slot, so give it the stance that needs
  the most judgment.

These stances are personas on one model route each. When the operator wants
different models answering the same question instead, PanCode's own
`dispatch` with `mode="council"` and a configured roster does that.

Make the call as above (one batched `tasks` call, the `mode="sequential"`
capacity fallback, `intent` for scope, no literal shell syntax). Rounds are sequential; a round's own perspectives are the one
dispatch call. Each task prompt carries the persona block, the decision
context, and the full transcript so far. Workers never edit files; the
debate is analysis only.

## Step 3. Run the rounds

1. **Positions.** Each perspective states its position, its strongest
   argument, and what evidence would change its mind.
2. **Responses.** Each perspective receives the round 1 transcript and must
   respond to named points from the others: concede, rebut, or sharpen.
3. **Convergence.** Each perspective states what it now agrees with, where it
   still disagrees and why that crux is the crux, and its final
   recommendation.

**Quick mode** (headless default, or a user asking for a light pass): round 1
plus synthesis. No responses round, no convergence round.

In full-debate mode, after round 1, read references/early-termination.md.

## Step 4. Synthesize

After the last round, you (the orchestrator) write the synthesis. When writing
it, read references/synthesis-format.md for its shape.

Cite the transcript (perspective and round) for every claim. Done when every
synthesis line has a citation and the recommendation names its crux.

## References

- When the request names a path or leaves the decision unclear, read references/invocation.md.
- When topic-derived stances are not obvious, read references/perspective-example.md.
- When dispatch is missing or every retry is denied, read references/degraded-mode.md.
- When the request may fit another tool better, read references/boundaries.md.
- When a rule's reason is in question, read references/rationale.md.
- Before reporting the synthesis, read references/red-flags.md.
