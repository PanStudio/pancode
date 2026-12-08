# Visuals, slide decks, and the martini-glass structure

Consult this reference during Phase 4 whenever the report includes tables,
charts, slide decks, or an interactive HTML deliverable.

## Finding titles, never topic labels

A reader should grasp the main point of a figure, table, or slide in a few
seconds, with enough axis labels, units, and sample sizes visible to check the
work underneath.

- **Weak (topic label):** "Throughput vs worker count"
- **Strong (finding title):** "Throughput plateaus past 8 workers because disk
  flushes saturate NVMe write bandwidth (n=20 runs)"

Test the whole deck or report by reading only its figure and slide titles in
sequence. If the titles alone do not tell the complete argument, rewrite the
titles until they do.

## One idea per slide

Each slide makes one claim supported by one visual, table, or concrete example.
Split any slide that asks the reader to hold two conclusions at once. Put the
claim in the slide title, the supporting evidence in the visual or three short
bullets below it, and drop decorative filler boxes.

## The martini-glass structure

When a dataset contains several interesting patterns and different readers care
about different slices, avoid dumping raw tables first or hiding the data
behind one fixed summary. Organize the report in three stages:

1. **Guided narrative (the stem).** Walk the reader sequentially through the
   central thesis and the two to four findings that drive the decision. Explain
   how to read each chart, scale, and baseline so the reader builds intuition.
2. **Explicit handoff (the neck).** State what remains open or slice-dependent
   and point out which dimensions vary across cohorts, hosts, or time.
3. **Open exploration (the bowl).** Provide structured appendix tables,
   per-segment breakdowns, or interactive filters (in an HTML report) so
   readers can inspect their own slices and test patterns you did not focus on.

## Checking HTML reports and decks

When writing a self-contained HTML report or slide deck (`write`), keep scripts
and styles self-contained and run `verify(check="frontend", path=<file>)` to
check HTML balance, CSS, script syntax, and local references before finishing.
Verify every displayed figure value against source data via `data` or `read`.
