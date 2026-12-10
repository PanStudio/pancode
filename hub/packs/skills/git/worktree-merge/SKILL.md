---
name: worktree-merge
description: Integrates finished worktree branches through one throwaway integration branch, testing after each merge and running the full suite before the main line moves, with exact rollback on failure. Not for creating worktrees; use worktree-create. Not for closeout; use branch-closeout.
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, POSIX-compatible shell
allowed-tools: read grep ls git bash tasks ask_user verify
metadata:
  pancode-triggers: "merge my worktrees; integrate these worktree branches; combine parallel branches; land finished worktrees"
  pancode-model-size: "any"
  pancode-agents: "main git-master"
  pancode-registry-id: "PanStudio/pancode"
  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/worktree-merge"
  pancode-audit: "pass"
---

# Worktree Merge

Integrate finished branches through a disposable integration branch. The
target moves only after every branch merged cleanly and the full validation
gate passed; nothing reaches the main line broken. Strategy mechanics,
rollback and base guards are in references/merge-strategies.md.

```text
/skill worktree-merge [--into <branch>] [--strategy merge|squash|ff] [--cleanup ask|keep] <branch...>
```

- Branches are required and merge in the order given; ask for them, never
  guess. Each must resolve with `git rev-parse --verify`.
- `--into` defaults to the current branch and must be a local branch.
- `--strategy`: `merge` (default, `git merge --no-ff`), `squash` (one
  conventional commit per branch) or `ff` (`git merge --ff-only`, fails on a
  diverged branch).
- `--cleanup ask` (default) asks before removing worktrees or branches;
  `keep` leaves them.

Reject unknown options. Run git commands one at a time, without `$(...)`.

## 1. Preconditions

1. Run from the repository root, not from inside a worktree.
2. The target has no uncommitted changes; if it does, stop.
3. Base guard: in a canonical-main-only repository (the project's
   instructions say so), maintainer integration stays local and nothing is
   pushed to the canonical remote.
4. Every branch resolves; a missing one stops the run before anything is
   created.

## 2. Detect the checks once

A fast check to run after each merge and the full gate for the end. In
PanCode, `verify({})` lists the declared checks and `verify({check:"<id>"})`
runs one; elsewhere, read CI workflows, Makefile targets and manifest scripts.

## 3. Integrate on a disposable branch

1. `git checkout -b integration-<first-branch> <into>`.
2. For each branch, apply the strategy. A conflict stops the run: name the
   branch and files and hand over to `resolve-merge-conflicts`; never resolve
   automatically here.
3. Run the fast check after each merge. A failure stops the run: roll back
   with `git checkout <into>` and `git branch -D integration-<first-branch>`,
   and report the breaking branch and its failure. The target is untouched.

## 4. Gate and land

1. Run the full gate on the integration branch. A failure rolls back as above.
2. Land: `git checkout <into>`, then `git merge --no-ff
   integration-<first-branch>` (or `--ff-only` after `squash` or `ff`), and
   delete the integration branch.
3. When other sessions commit to the same target (parallel lanes), land
   without touching the shared index: build the merge with
   `git merge-tree --write-tree <into> <integration>`, record it with
   `git commit-tree <tree> -p <into> -p <integration>`, and advance with
   `git merge --ff-only <commit>` only while the target still equals the head
   you recorded; if it moved, integrate again.

## 5. Clean up

With `--cleanup ask`, ask before removing anything, then run
`branch-closeout`: prove each branch landed, remove its worktree with
`git worktree remove` (never `rm -rf`), delete it with `git branch -d`, and
audit what survives. With `keep`, touch nothing.

## 6. Report

Strategy, each branch's fast-check result, the full gate, the merge commit on
the target, and the cleanup status with the refs that remain.

## Red flags

- Merging straight into the target without a disposable branch.
- Conflicts resolved without the user.
- The fast check skipped between merges, losing which branch broke it.
- Worktrees or branches deleted under `keep` or without confirmation.
- Integration or topic branches pushed to a canonical-main-only remote.
