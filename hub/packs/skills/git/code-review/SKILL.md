---
name: code-review
description: "Reviews a change (the working tree, a branch, a commit range or a PR) against its acceptance criteria, the project's documented standards and plain correctness, and reports only findings that cite code and evidence, with a pass or fail verdict. Read-only. Not for fixing what it finds; use fix-issue. Not for weighing a design before code exists; use design-council."
license: LicenseRef-PanCode-1.0
allowed-tools: read grep find ls git code_nav context bash verify dispatch monitor ask_user
metadata:
  pancode-triggers: "review this change; review my branch; code review since main; review this PR; check this diff against the issue"
  pancode-model-size: "any"
  pancode-agents: "main"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/git/code-review"
  pancode-audit: "pass"
---

# Code Review

Judge one change the way a careful maintainer would: does it do what it was
asked to, does it follow this project's own rules, and is it correct. Report
only what you can point at; a finding without a `path:line` and evidence is
an opinion, and opinions stay out. This skill never edits and never posts.

```text
/skill code-review [<base ref> | <a..b> | <PR number>] [issue, PRD or plan path]
```

The steps are the plan; do not open a task board. With no operator, state
your reading of an unclear subject or criterion and proceed.

## 1. Fix the subject

- A range or base in the request wins. A PR number: `gh pr view <n>` and
  `gh pr diff <n>`. Otherwise the branch since its merge base with the
  project's integration branch, or the working tree against `HEAD` when the
  branch has no commits of its own.
- List what changed: in PanCode, the `git` tool with `op="diff"` and
  `op="log"` (`stat: true`); elsewhere `git diff --stat <base>` and
  `git log --oneline <base>..`.
- An empty diff ends the review; say so.

## 2. Gather the criteria

- **Spec**: the acceptance criteria from the named issue, PRD or plan, else
  the PR body and commit messages. Number them. With none, the spec axis
  checks only what the commit messages claim, and the report says so.
- **Standards**: only documented rules count. Read the project's instruction
  files (`PANCODE.md`, `AGENTS.md`, `CONTRIBUTING.md`, `CLAUDE.md`) and the
  linter configs, and keep each rule with its file and line.

## 3. Map the blast radius

For each changed symbol or file, find its callers and the tests that reach
it. In PanCode, `code_nav` with `mode="symbol"` and `related=true` (or
`mode="outline"` on the path) returns the owning file, importers and test
importers; elsewhere, search for the symbol. Importers are import edges, not
proof of a call. Done when every changed file has its callers and tests
listed, or "none found".

## 4. Review on three axes

- **Correctness**: logic errors, unhandled inputs and states, callers the
  change breaks, races, leaks, error paths, security boundaries.
- **Spec**: each criterion met, unmet or unverifiable, with evidence.
- **Standards**: each documented rule the change breaks, citing the rule.

In PanCode, run the axes as one `dispatch` with `mode="parallel"` and one
read-only `reviewer` task per axis. Each task is self-contained: the base,
the changed files, the blast radius, that axis's numbered criteria or rules,
and "report only findings with path:line and evidence". Scope it with
`intent.read_roots`. Split a large diff by file group, not by axis. A
reviewer's verdict is a claim until you read its cited lines. With no
operator (no `ask_user`), a multi-task plan can need an approval nobody can
give, so skip the dispatch; there, when the dispatch is refused, and outside
PanCode, work the three axes one after another yourself.

## 5. Run the checks

In PanCode, `verify({})` lists the project's declared checks and
`verify({check:"<id>"})` runs one; run those that reach the changed code.
Elsewhere, the project's test, typecheck and lint commands. A red check is a
finding; a check you could not run is named as unrun, never as passed.

## 6. Confirm before reporting

Read every cited line yourself. Drop a finding you cannot ground. Confirm a
suspected defect by reproducing it (a failing test or a scratch run from
`mktemp -d`), or mark it `suspected`. In PanCode a read-only `debugger` task
whose falsification command sits on a `check: <command>` line confirms it as
a gate without spending your context. Done when every remaining finding has
evidence you saw.

## 7. Report

Use references/report.md. Lead with the verdict: **fail** when any blocker
stands (a correctness defect, an unmet criterion, a red check), else
**pass**, with notes when there are any. Then findings ranked blocker first,
the criteria table, the checks with their results, and what was not reviewed.

Leave style to the project's linter: a preference no documented rule backs is
not a finding. This skill never edits and never posts: if the user later asks
to post the review as a PR comment or status, treat that as a separate outward
action (in PanCode, confirm it with `ask_user` and `exposure: "outward"`).

## Red flags

- A finding with no `path:line`, or one you did not read yourself.
- A standards finding with no rule behind it.
- "Tests pass" with no command and result.
- A reviewer worker's verdict passed on unread.
- Edits, commits or PR comments from this skill.
