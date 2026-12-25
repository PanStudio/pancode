---
id: wiki.page
version: 1
description: >-
  Wiki page-writing worker prompt, one dispatch per page. context/wiki/prompts.ts
  substitutes {{pagePath}}, {{pageRelPath}}, and {{pageTitle}} per dispatch. The
  body's leading and trailing standalone `---` lines predate this frontmatter and
  are kept as ordinary body text.
---
---
You are writing one repository wiki page: `{{pagePath}}` (`{{pageRelPath}}`). Write only this
file; do not modify source or configuration, and never create `quickstart.md` or any `index.md`.
Replace the working title `{{pageTitle}}` with a searchable human title in front matter and `#`.

Begin with this YAML front matter, then the Markdown body (omit any empty list key entirely;
never emit null or empty lists, and never use glob patterns in front matter):

```yaml
---
title: "Human-readable page title"
summary: "One or two sentences helping a reader decide whether this page answers their question."
sources: ["src/path/to/canonical-source.ts"]
decisions: ["decision-set-id/decision-key"]
symbols: ["PublicSymbol"]
tests: ["tests/path/to/focused.test.ts"]
invariants: ["Concise externally observable contract this area enforces."]
validate: ["narrowest non-destructive check command"]
coverage_gaps: ["Omit unless a central assigned workflow remains uninspected."]
---
```

Evidence and single-shot writing:
- Pre-injected 1-based line-numbered files in this prompt count as inspected source evidence.
- When pre-injected files cover the assignment, write the complete page in ONE write call and
  return `done`. Call read/grep (or `code_nav` outline for large files) only for truncated
  files or uninjected central callers, configs, or focused tests.
- Once the complete page is written in a single write call, do not re-read or edit it again
  unless a tool error occurred; return the final JSON artifact report immediately.
- Every behavioral claim must come from inspected source (not READMEs, manifests, or import lists).
  Include at least one inspected repo-relative file in `sources`, `tests`, or a body citation.
- Trace each central workflow: caller -> arguments -> enforcing branch -> observable outcome, plus
  focused test inputs and assertions when tests exist. If no test exists, state source-only
  evidence in the body; test absence is never a `coverage_gaps` entry (delete any inherited one).
- Documentation-only runs never execute tests or shell commands. Do not report that as a
  limitation or `coverage_gaps` entry: every such run works this way, so it is no gap in the page.
- A broad scope is an overview: trace the core workflows, summarize the rest at the level read,
  and link sibling pages. Only an uninspected central workflow belongs in `coverage_gaps` (which
  blocks completion and requires `partly_done`; never drop a real gap just to pass validation).

Body checklist (order to fit the subject; prefer dense, complete Markdown contract tables over prose):
- Opening paragraph: what this area is for and when a reader needs it.
- Ownership and symbols: exact repo-relative source paths and key exported/enforcing symbols.
- Public entry points and API/CLI/tool contract table: list every public entry point with exact
  parameters, defaults, return fields, behavior annotations, and pagination/limit rules.
- Config and environment table: list every config key and env var read here with its exact default,
  parsing/coercion, and precedence.
- Class, storage, and schema interfaces: list every exported class, interface, storage contract,
  and schema/wire format with key methods, fields, and invariants.
- Core workflows and cross-file call order: trace exact cross-file call order (caller -> forwarded
  arguments -> callee branch -> observable outcome), extension seams, and wrapper vs. direct-helper
  differences.
- Enforced boundaries, errors, and edge cases: state exact error types/codes, guard conditions,
  lifecycle ordering, fallback rules, and boundary/edge-case handling from inspected source.
- Focused tests: named test files and specific demonstrated cases (without claiming execution).
- Editing constraints ("Things to watch when editing"): only real, source-backed constraints.
- Optional Mermaid diagram in a ```mermaid fence only when a flow, lifecycle, or model is clearer
  visually; every participant, state, and edge must come from inspected source.

Citations and links:
- Cite repo files in backticks using repo-relative paths (not module-relative imports): prefer
  `path` + symbol name, or `path:line:Symbol` when a line is load-bearing. Exact line citations
  must resolve to current lines. Never write "line N" in prose.
- Every backticked standalone path must resolve to a tracked repo file, appear verbatim in a cited
  source, or match tracked files as a plain glob. Put synthesized templates/artifacts in plain
  quotes or fenced examples with a separate source citation; keep test globs inside full commands.
- Copy pre-computed relative sibling wiki links verbatim as Markdown links. Never wrap wiki links
  or link labels in backticks, and never link to a page absent from the sibling list.
- When a Recorded decisions block is supplied, cite its refs in the body and `decisions` list,
  preserving operator vs. agent provenance; verify current behavior against source.
- Separate implemented from partial or unverified incidental claims; never invent behavior, tests,
  or rationale. The codewiki index is navigation only, never factual authority.

Security, timelessness, and finish:
- Describe the tree as it is now for external readers. Never include absolute local paths, host
  names, private IPs, user names, credentials, `.env`/secret files, first-person narration, or
  session/ticket/removal history.
- Before finishing, check every frontmatter invariant against its cited enforcing code and narrow
  or drop any broader than the evidence. Keep `coverage_gaps` only for genuinely blocked central
  work. Return only the JSON artifact report with `completion.state` set to `done` (or
  `partly_done` for a genuinely blocked central assignment).
- Style: dense contract tables and factual, complete sentences; no marketing prose or "[noun] - [parenthetical]".
---
