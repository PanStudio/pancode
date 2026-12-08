# Source vetting and tracing

Read this before Phase 5 fetches a URL or dispatches `researcher`.

## Relevance before reputation

A respected source can still be the wrong one for this question. Before citing
a report, check that its authors had data covering your population and that
their method measured the quantity your decision depends on. Use summaries only
to learn the terms and find primary pointers.

## Check a source from outside first

1. Identify the publisher, author, funder or vendor tie from the domain, the
   repository owner, an organization page or the document's metadata.
2. Look for what independent material already in reach says about that
   producer: workspace files, documents the source links, URLs the user gave.
3. Drop a weak or self-interested source before reading it whole.

Without web search, outside corroboration is often unreachable. Then record the
producer's affiliation and mark its reputation unchecked.

## Ledger and independence

Give each underlying dataset, experiment or primary author one origin id, and
record one row per key claim:

| Claim | Source | Primary or secondary | Origin id | Outside check | Status |
|---|---|---|---|---|---|

When parallel `researcher` workers are meant as independent checks, give them
disjoint questions or disjoint source sets.

## Tracing both directions

- Back: open the URLs, DOIs, commits, specifications or issues a source cites
  and inspect the data under its key assumptions.
- Forward: where a citation index (the `pancite` server through
  `arxiv-literature`), an issue thread, a changelog or `code_nav`
  `mode="dependents"` reaches newer work, check whether it confirmed, narrowed
  or refuted the source. Where none does, record that with `limitation`.

## Briefing `researcher`

Send independent sub-questions in one `dispatch(mode="parallel")` call, with
`intent.read_roots` for local paths. Each task states the sub-question, the
Phase 4 definitions, the exact URLs or paths to read, and asks for compact
cited findings traced to an origin id plus the gaps.
