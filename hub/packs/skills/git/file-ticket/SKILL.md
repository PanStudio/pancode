---
name: file-ticket
description: "Turns something noticed mid-session into a tracker issue: captures evidence, dedups against existing issues, composes a labeled issue with acceptance criteria, confirms, and creates it via gh. Not for batch ticket creation from a PRD; use backlog. Not for diagnosing an existing issue; use fix-issue."
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, gh CLI >=2.0.0 (authenticated for issue operations), POSIX-compatible shell
allowed-tools: read grep ls git bash tasks ask_user code_nav report
metadata:
  pancode-triggers: "file a ticket; open an issue for this; log this bug; ticket this behavior; create a tracker issue"
  pancode-model-size: "any"
  pancode-agents: "main"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/git/file-ticket"
  pancode-audit: "pass"
---

# File Ticket

Turn one observed behavior into one well-formed tracker issue, then stop. The
ticket is the deliverable; the fix belongs to `fix-issue`. Template, label and
milestone discovery is in references/issue-discovery.md; the default body is
assets/issue-template.md.

```text
/skill file-ticket [--repo owner/repo] [--type bug|enhancement|documentation|question] [--milestone name] <observation>
```

- The observation is required unless the session just established it; if
  missing, ask for the observed behavior.
- `--repo` defaults to the detected canonical repository and must match
  `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`.
- `--type` is inferred from the observation or confirmed; never guess between
  bug and enhancement.
- `--milestone` must match an open milestone.

Reject unknown options. Write every body to a file and pass `--body-file`;
never put user text inside a quoted shell string.

## 1. Capture

Before anything scrolls away, record:

- **Type**: bug, enhancement, documentation or question.
- **Observed and expected**: what happened, in the reporter's words, and what
  should have.
- **Reproduction**: only steps actually performed; a repro you did not run is
  written "unverified".
- **Evidence**: `file:line` when the location is known or one short search
  finds it (in PanCode, `code_nav` with `mode="symbol"` first). Stop
  searching after a few minutes.

Done when every bullet is filled or marked unknown.

## 2. Repository and dedup

When the repository is `panmorphic/pancode`, the session is PanCode and the
working directory is not a checkout of that repository, stop here and draft a PanCode report instead: the `report` capability through
`gateway` with `action="draft"` (`gateway(op="describe")` gives its fields).
The operator reviews and sends it; never run `pancode report send` (the
`report` tool never sends anything).

1. Resolve `--repo`, or detect it with `gh repo view`.
2. Search existing issues:
   `gh issue list --repo <owner/repo> --search "<key terms>" --state all --limit 20`.
   A failing `gh` (not authenticated, no network) is reported exactly, and the
   run stops rather than filing blind.
3. Open duplicate: do not file. Draft a comment with the new evidence and
   repro, confirm it (step 4), post it with
   `gh issue comment <id> --repo <owner/repo> --body-file <file>`, report
   that issue's URL and end.
4. Closed duplicate: file a new issue that links it.

## 3. Compose

1. Discover templates, labels and open milestones
   (references/issue-discovery.md).
2. Title: a conventional tag and a specific imperative summary (`fix: ...`,
   `feat: ...`, `docs: ...`), never a bare noun.
3. Body: problem (observed and expected), reproduction, evidence, acceptance
   criteria as a checkable list, links. The repository's template wins over
   the default.
4. Labels: one type label plus existing area or component labels. Propose a
   missing label in the confirmation; never create one silently.

## 4. Confirm every outward action

Show the repository, title, labels, milestone and the complete body, and get
explicit approval. When the project's instructions grant filing without
confirmation, file and report the URL. Creating or commenting on an issue cannot be taken back;
in PanCode, ask with `ask_user` and `exposure: "outward"`, which holds the
action for the operator. Nothing is created before the answer.

## 5. Create and hand off

`gh issue create --repo <owner/repo> --title "..." --body-file <file> --label "..." [--milestone "..."]`,
exactly once. Verify with `gh issue view`, report the number and URL, and
name the next step: `fix-issue`.

## Red flags

- Filing without the dedup search.
- Commenting on a duplicate without confirmation.
- Sliding into fixing the bug.
- `--body "..."` with raw user text instead of `--body-file`.
- Labels or milestones created that nobody approved.
- Several tickets in one run; that is `backlog`'s job.
