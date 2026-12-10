---
name: ship
description: "Ships finished work: writes one reviewed atomic commit, keeps maintainer branches local, or pushes a contributor branch to their fork and opens a PR only on explicit intent. Not for producing the change; use fix-issue."
triggers:
  - ship this
  - commit this
  - commit and open the PR
  - push and open a pull request
  - get this up for review
version: 0.5.5
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, gh CLI >=2.0.0 (required for pr mode), POSIX-compatible shell
allowed-tools:
  - read
  - grep
  - ls
  - git
  - bash
  - verify
  - tasks
  - ask_user
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/ship
  audit: pass
  model-size: any
  agents:
    - main
    - coder
    - git-master
---

# Ship

Move finished, verified work out safely, one mode at a time: a local commit,
a contributor fork PR, or a closeout after merge. Remote detection and
publication rules are in references/remote-and-branch-policy.md; the default
PR body is assets/pr-template.md.

```text
/skill ship commit [--issue N] [paths...]
/skill ship pr [--base <branch>] [--fork <remote>] [--issue N]
/skill ship closeout [--base <branch>]
```

- `commit` stages and records one atomic conventional commit. It never pushes
  and never opens a PR. Without paths, show the candidate list and confirm it.
- `pr` pushes the topic branch to the contributor's fork and opens a PR
  against the canonical base.
- `closeout` cleans up after a verified merge through `branch-closeout`.
- `--base` defaults to the project's integration branch or the detected
  default branch; `--fork` is detected from remote URLs and is never assumed
  to be `origin`; `--issue` adds `fixes #N` or `refs #N`.

Reject unknown options. Validate ref names and paths before any git command,
and pass free text through a file (`--body-file`), never interpolated into a
shell string.

## 1. Project conventions win

Read the project's instructions (`PANCODE.md`, `AGENTS.md`, `CONTRIBUTING.md`,
`CLAUDE.md`) for commit format, PR template and branch policy; a declared
policy overrides every default here.

## 2. Commit

1. Review the whole tree: in PanCode, the `git` tool with `op="status"` and
   `op="diff"`; elsewhere `git status --porcelain` and `git diff HEAD`.
2. Leave out secret-shaped files (`.env*`, keys, credentials), build output
   and unrelated changes. Stage explicit paths only, never `git add -A`.
3. One conventional commit, `<type>(<scope>): <imperative summary>`, with the
   issue footer when `--issue` is set. In PanCode, the `git` tool's
   `op="commit"` records it. Never hand-write attribution trailers.
4. A failing hook or signature: report the exact error and stop. Use
   `--no-verify` only on the user's explicit instruction.
5. In `commit` mode, report the new commit's stat and stop.

## 3. Gate publication

For `pr`, classify the remotes (references/remote-and-branch-policy.md) and
stop on any of these:

- On the base branch itself: work must be on a topic branch.
- Uncommitted changes remain.
- Canonical-main-only repository: a maintainer clone keeps topic branches
  local and hands off for local integration (`worktree-merge`); a contributor
  pushes to the fork only.
- An open PR already exists: print its URL. A merged one: suggest
  `closeout`.

## 4. Push and open the PR

A push and a PR cannot be taken back. Confirm the exact remote, branch, title
and body first; in PanCode, ask with `ask_user` and `exposure: "outward"`,
which holds the action for the operator.

1. Push with an explicit refspec:
   `git push -u <fork> refs/heads/<topic>:refs/heads/<topic>`.
2. Open the PR against the canonical repository:
   `gh pr create --repo <owner/repo> --base <base> --head <fork-owner>:<topic> --title "..." --body-file <file>`.
3. Use the repository's PR template, else assets/pr-template.md: summary,
   changes, the validation commands actually run with their results, and
   linked issues.
4. When the branch's commits carry PanCode's credit, end the body with it.
   List identities with
   `git log --format='%an <%ae>%n%(trailers:key=Assisted-by,key=Co-authored-by,valueonly)' <base>..HEAD`;
   if one names PanCode, add a blank line and `Assisted-by: ` with that
   identity copied exactly as the last line. Otherwise add none.
5. Report the PR URL and number.

## 5. Closeout

Only on the user's explicit request, after the merge is verified on the
canonical base: run `branch-closeout`.

## Red flags

- `git push` or `gh pr create` when the user asked only for a commit.
- Treating `origin` as the fork or as canonical without checking its URL.
- A topic branch pushed to a canonical-main-only repository.
- `git add -A` without inspecting untracked files.
- Validation claimed that never ran.
- Branches or worktrees deleted without merge evidence.
