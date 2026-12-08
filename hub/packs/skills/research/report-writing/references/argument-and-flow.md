# Argument structure and old-to-new flow

Read this reference during Phase 3 before drafting body sections or repairing a
rough draft.

## Mapping the reader gap

Before writing prose, fill three short lines for the target reader:

1. **Already holds:** facts, architecture, or mental model the reader arrives with.
2. **Stale or wrong:** assumptions the report must replace explicitly.
3. **Needs to act:** the exact gap between what they know and the decision ahead.

Write inside that gap. Skipping what the reader already knows forces them to
guess how each section connects to their work.

## Three-move paragraph build

Every substantive paragraph carries three parts in order:

1. **Claim:** one specific, arguable assertion that advances the central thesis.
2. **Evidence:** the measurement, log line, query output, commit, or source
   backing it (verified with `read`, `grep`, `data`, or `git`).
3. **Implication:** what the evidence shows and how it moves the broader
   argument. Readers want what you understood from the data, not raw numbers
   dropped without interpretation.

## Old-to-new information chaining

Introduce new material through something the reader already has from the
previous sentence or paragraph:

- **Broken:** "Queue depth stays under 4 on small batches. Tail latency spikes
  past 900 ms whenever compaction overlaps checkpointing." (Two new subjects
  collide; the reader must guess the link.)
- **Linked:** "Queue depth stays under 4 on small batches, so request volume
  alone does not explain the 900 ms tail spikes. Those spikes appear only when
  background compaction overlaps checkpointing." (Old concept "900 ms tail
  spikes" bridges directly into the new cause "compaction overlaps
  checkpointing".)

Do not mask a broken transition with "therefore", "however", or "consequently".
If removing the connector exposes a jump in logic, rewrite the sentence order
so the logical relation stands on its own.

## The cover-the-next-paragraph test

Read each paragraph and ask what question a reader who knows less than you
would ask next. The following paragraph must answer that question or set up the
next step. If only your section headings hold the outline together, you wrote
a list under headings rather than a connected argument; add explicit bridges
or reorder sections until prose flows without heading crutches.
