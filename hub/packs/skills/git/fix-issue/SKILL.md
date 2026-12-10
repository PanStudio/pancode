---
name: fix-issue
description: "Resolves a tracker issue end to end: fetches it, diagnoses only when the issue does not name the code, fixes test-first, and self-reviews against the acceptance criteria, leaving a verified uncommitted change. Not for filing; use file-ticket. Not for committing or PRs; use ship."
triggers:
  - fix issue 123
  - take this ticket
  - resolve the bug in issue
  - implement this tracker issue
  - fix a GitHub issue end to end
version: 0.3.4
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, gh CLI >=2.0.0 (authenticated for issue viewing), POSIX-compatible shell
allowed-tools:
  - read
  - grep
  - find
  - ls
  - git
  - bash
  - verify
  - context
  - code_nav
  - dispatch
  - tasks
  - write
  - edit
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/fix-issue
  audit: pass
  model-size: any
  agents:
    - main
    - coder
---

# Fix Issue

Resolve one tracker issue: diagnose only what the issue leaves unknown, fix
test-first, and verify against the issue's own acceptance criteria. The skill
ends with a verified, uncommitted change and a report; committing, pushing and
PRs belong to `ship`. Why-chains, RCA and maintainer constraints are in
references/diagnosis-and-rca.md.

```text
/skill fix-issue [--repo owner/repo] <42 | #42 | https://github.com/<owner>/<repo>/issues/42>
```

The issue is required; ask for it when missing. A full URL names its own
repository; otherwise `--repo` or the detected canonical repository. Validate
the number as digits and the repository as `owner/repo`, and reject unknown
options.

## 1. Fetch and gate

1. `gh issue view <id> --repo <owner/repo>`; if that fails,
   `gh api repos/<owner>/<repo>/issues/<id>` and its `/comments`. Never invent
   issue content: when both fail and the user pasted nothing, report it and
   stop.
2. Before touching code: a closed issue, or one with a linked PR, is reported
   and continues only on the user's confirmation. Maintainer comments that set
   constraints, interfaces or budgets bind the fix.

## 2. Diagnose only the unknown

- The issue cites the code (`file:line`, a stack trace, a commit): read that
  code and confirm; skip broad exploration.
- The cause is unknown: build a why-chain where every link cites code or
  observed runtime state. In PanCode, start with `code_nav` (`mode="symbol"`
  with `related=true` for the owning file, importers and tests); on a large
  or unfamiliar codebase a main session can dispatch a read-only `scout` to map
  the path or a `debugger` to name the cause, so the search stays out of your context.
  Their reports are leads until you read the cited lines.

## 3. Fix test-first

1. Write a focused test that reproduces the defect.
2. Run it and watch it fail for the stated reason.
3. Make the smallest change that removes the root cause.
4. Stay inside the issue. Adjacent defects go in the report or to
   `file-ticket`, never into this change.

## 4. Verify

1. The reproducing test passes.
2. The project's checks pass: in PanCode, `verify({})` lists the declared
   checks and `verify({check:"<id>"})` runs one; elsewhere, the project's
   test, typecheck and lint commands. Add any validation the issue names.
3. Self-review the diff against each acceptance criterion with real evidence.

## 5. Report and stop

Leave the tree uncommitted and report: the root cause (why-chain or the
issue's verified evidence), files changed with line counts, each acceptance
criterion with its evidence, the commands run with their actual results, and
out-of-scope follow-ups. Hand off to `ship`, or to `code-review` first when
the change deserves an independent read.

## Red flags

- Re-deriving a root cause the issue already documents correctly.
- Implementation edited before a reproducing test fails.
- Out-of-scope refactors bundled into the fix.
- "All checks pass" without the commands and their output.
- A commit, push or PR from this skill.
