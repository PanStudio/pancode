# Source vetting, independence, and citation tracing

Read this reference before Phase 5 fetches URLs or dispatches `researcher`.

## Reachable vs unreachable sources

Never fabricate URLs or treat model memory as retrieved evidence.

- **Reachable directly:** workspace files and history (`read`, `grep`, `find`,
  `ls`, `code_nav`, `git`), local tabular and scientific data (`data`), exact
  URLs given by the user, exact reference URLs extracted from retrieved pages
  or files (`web_read`, `web_fetch`), and arXiv queries after loading
  `arxiv-literature` via `context`.
- **Unreachable directly:** open-web discovery for unknown URLs, paywalled
  pages, private sites, and forward citation counts when no citation index or
  MCP server (such as `pancite`) is installed. Call `limitation` for each gap
  and ask the user for specific URLs or exported records if the gap can flip
  the decision.

## Relevance and source tier

Use secondary and tertiary summaries (blog posts, overview articles, release
digests) only to map terminology and find primary pointers. Answer kept
sub-questions from primary evidence: raw data, source code, specifications,
official changelogs, financial filings, or original measurements.

Prestige does not settle relevance. Before citing any report, check two things:
whether its authors had access to data covering your population, and whether
their method measured the same quantity your decision depends on.

## Lateral reading before deep reading

Before spending context reading an unfamiliar external document, check it from
outside first:

1. Identify the publisher, author, funding, or vendor tie (domain, repository
   owner, org page, or metadata headers).
2. Check whether independent sources already in the workspace, linked docs, or
   user-supplied URLs corroborate or dispute the producer's track record.
3. Separate marketing or AI-generated summaries from primary technical records.
4. Drop weak or self-interested sources early instead of reading them whole.

When no external corroboration URL is reachable without web search, note the
producer's affiliation and mark external reputation unchecked.

## Independence over source count

Trace every key statistic or claim back to the underlying dataset, experiment,
or primary author, and assign one origin id per underlying source. Give
parallel `researcher` workers disjoint questions or distinct source sets when
you want independent checks; workers sharing one source list or briefing yield
one confirmation.

Record one row per key claim in your source ledger:

| Claim | Source | Tier (primary/secondary) | Origin id | Lateral check | Status |
|---|---|---|---|---|---|

## Bidirectional citation chasing

From each strong primary source, trace in both directions:

- **Backward.** Pull referenced primary URLs, DOIs, commits, specs, or issue
  links to inspect the foundational data behind key assumptions.
- **Forward.** Where a citation index (such as `pancite` via `arxiv-literature`),
  issue tracker thread, changelog, or repository `code_nav` (`mode="dependents"`)
  exists, check newer work that confirmed, narrowed, or refuted the source.
  When no forward index is reachable, record that limit explicitly.

## Bounded `researcher` dispatch

Dispatch `researcher` only when reading multiple sources would crowd main
context. Batch independent sub-questions in one `dispatch(mode="parallel", ...)`
call (fall back to `mode="sequential"` if denied for capacity); declare
relative `intent.read_roots` for local work and pass exact URLs for external
reads. State in each task:
- the exact sub-question and locked Phase 4 definitions;
- explicit URLs or workspace paths only (no open web search);
- trace every claim to its primary origin id and note any lateral-read flags;
- return compact cited findings and missing gaps only.
