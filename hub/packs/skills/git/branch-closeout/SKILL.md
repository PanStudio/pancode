---
name: branch-closeout
description: Proves merged work on the canonical base, inspects and removes associated worktrees through Git, deletes local branches safely, and audits surviving repository refs. Not for creating worktrees; use worktree-create. Not for integrating branches; use worktree-merge.
triggers:
  - close out this branch
  - clean up merged branch
  - remove merged worktree
  - closeout branch
  - branch-closeout
version: 0.1.3
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, gh CLI >=2.0.0 (optional for remote PR verification), POSIX-compatible shell
allowed-tools:
  - read
  - grep
  - ls
  - git
  - bash
  - tasks
  - ask_user
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/branch-closeout
  audit: pass
  model-size: any
  agents:
    - main
    - git-master
---

# Branch Closeout

Safely tear down local scaffolding after work has merged. Closeout proves landing evidence before removing any ref or worktree, distinguishes canonical and fork remotes, protects dirty or ignored worktree state, and audits surviving repository references.

Commands and edge cases are in references/closeout-checklist.md.

```text
/skill branch-closeout [--canonical <remote>] [--base <branch>] [--delete-fork-branch] <branch...>
```

- Branches are required; ask for them, never guess. Each must pass
  `git check-ref-format --branch <branch>`.
- `--canonical` defaults to the remote whose URL matches the canonical
  repository; `--base` to its default branch.
- `--delete-fork-branch` also deletes the branch on the contributor's fork,
  and is refused when the fork resolves to the canonical repository.

Reject unknown options, and never put user text inside a quoted shell
string.

## 1. Detect remotes and policy

1. Identify `<canonical>` remote: inspect `git remote -v` and `gh repo view`.
2. Identify `<base>` branch: inspect `gh repo view --json defaultBranchRef` or check `git symbolic-ref refs/remotes/<canonical>/HEAD`.
3. Identify `<fork>` remote: locate the contributor's personal fork remote if `--delete-fork-branch` is requested. If `<canonical>` is the only remote, fork deletion is not applicable.

## 2. Prove integration

Never delete a branch based on similar commit subjects or author names alone.
For each `<branch>`:
1. `git fetch --prune <canonical>`
2. **Direct ancestry**: Check if the branch is fully merged:
   ```bash
   git merge-base --is-ancestor <branch> <canonical>/<base>
   ```
3. **Squash or Cherry-Pick**: If ancestry fails, verify if a squash merge landed via PR:
   ```bash
   gh pr view <branch> --repo <canonical> --json state,mergedAt,mergeCommit
   ```
   Confirm that the reported `mergeCommit.oid` is present on `<canonical>/<base>`.
4. If no landing evidence is found, **STOP**: report that `<branch>` is unmerged and refuse to delete it.

## 3. Inspect worktree state

1. Query registered worktrees via `git worktree list --porcelain`.
2. If a worktree is registered for `<branch>`:
   - Check for uncommitted tracked modifications: `git -C <path> status --porcelain`
   - Check for untracked and ignored artifacts: `git -C <path> status --ignored --porcelain`
   - If dirty changes or non-rebuildable artifacts exist, prompt the user via `ask_user` before removal.
3. Remove the registered worktree with `git worktree remove <path>`.
   - Never use `rm -rf`.
   - Use `--force` only if the user explicitly approved discarding remaining uncommitted/untracked artifacts.

## 4. Delete branches safely

1. Delete the local branch:
   ```bash
   git branch -d <branch>
   ```
2. If git requires `-D` (as when a squash merge was used), confirm landing evidence, explain why `-d` warned, and prompt for confirmation before running `git branch -D <branch>`.
3. If `--delete-fork-branch` is set and authorized (a remote delete cannot be taken back; in PanCode, confirm with `ask_user` and `exposure: "outward"`):
   - Verify `<fork>` is not `<canonical>`.
   - Run `git push --delete <fork> refs/heads/<branch>`.
   - Never delete branches from `<canonical>`, and never delete `<base>`.

## 5. Report surviving state

Audit and output the complete survivor inventory:
- Remaining worktrees (`git worktree list`)
- Remaining local branches (`git branch`)
- Remaining stashes (`git stash list`)
- Local-only tags (`git tag -l` vs remote tags)
- Canonical remote heads (`git ls-remote --heads <canonical>`)

In a canonical-main-only repository, the expected canonical head set is strictly `refs/heads/<base>`. Report any extra heads as anomalies.

## Red flags

- Deleting a branch without verifying ancestry or squash PR evidence on the canonical base.
- Deleting or attempting to delete canonical `main` or canonical remote branches.
- Using `rm -rf` instead of `git worktree remove`.
- Force-removing a dirty worktree without explicit user approval.
- Implicitly dropping stashes, local tags, or unrelated branches during cleanup.
