---
name: resolve-merge-conflicts
description: Resolves a merge, rebase, or cherry-pick stopped on conflicts by reconstructing both sides' intent, validating with the project's own checks, and completing the operation. Not for integrating many branches; use worktree-merge.
triggers:
  - merge conflict
  - fix these conflicts
  - finish the merge
  - finish the rebase
  - resolve conflict markers
version: 0.4.3
license: LicenseRef-PanCode-1.0
compatibility: git >=2.30.0, POSIX-compatible shell
allowed-tools:
  - read
  - grep
  - ls
  - git
  - bash
  - edit
  - write
  - verify
  - tasks
  - ask_user
pancode:
  registry-id: PanStudio/pancode
  source-url: https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/git/resolve-merge-conflicts
  audit: pass
  model-size: any
  agents:
    - main
    - coder
    - git-master
---

# Resolve Merge Conflicts

Resolve conflicts stopped during a merge, rebase, or cherry-pick from intent, not from picking whichever side makes markers disappear. The job ends with the operation completed and the project's validation checks green.

Operation detection, the rebase ours and theirs reversal, and patterns for every conflict type (content, modify and delete, rename, binary, submodule, lock files) are in references/conflict-matrix.md.

```text
/skill resolve-merge-conflicts [--checks auto|<command>] [--continue|--no-continue]
```

- `--checks auto` (default) runs the project's own checks: in PanCode the
  declared ones `verify({})` lists, elsewhere those detected from CI
  workflows, a Makefile or manifests. A command runs that instead.
- `--continue` (default) finishes the operation after validation;
  `--no-continue` leaves the resolution staged and stops.

Reject unknown options. Run git commands one at a time, without `$(...)`,
and write no task board or artifact file.

## 1. Map the state and operation

Identify the in-flight operation (references/conflict-matrix.md):
- **Merge**: `.git/MERGE_HEAD` exists. `HEAD` is ours (target branch), `MERGE_HEAD` is theirs (incoming branch).
- **Rebase**: `.git/rebase-merge` or `.git/rebase-apply` exists. Ours and
  theirs are reversed: `HEAD` ("ours") is the upstream being rebased onto, and
  `REBASE_HEAD` ("theirs") is your commit being replayed.
- **Cherry-pick**: `.git/CHERRY_PICK_HEAD` exists. `HEAD` is target branch, `CHERRY_PICK_HEAD` is commit being cherry-picked.

Query all unmerged paths:
```bash
git diff --name-only --diff-filter=U
```

## 2. Reconstruct both intents

For each conflicting file, determine why each side modified the code:
- Check commit logs:
  ```bash
  # In merge:
  git log --oneline HEAD..MERGE_HEAD -- <file>
  git log --oneline MERGE_HEAD..HEAD -- <file>
  # In rebase:
  git log -1 REBASE_HEAD -- <file>
  ```
- Read commit messages and linked issue references. A resolution without understanding both intents is an ungrounded guess.

## 3. Resolve each conflict by type

Handle each file according to its conflict class:
- **Content conflict markers**: Preserve both changes if compatible (e.g. non-overlapping functions or independent parameters). If incompatible, select the change aligned with the operation goal, or prompt the user via `ask_user`. Verify no markers remain:
  ```bash
  grep -rn "<<<<<<<\|>>>>>>>" <files>
  ```
- **Add / Add**: Merge file contents if same concept, or rename if distinct concepts.
- **Modify / Delete**: Trace whether deletion was deliberate refactoring or accidental; preserve or remove accordingly.
- **Rename**: Follow renamed files and integrate changes into the canonical filename.
- **Binary files**: Check out appropriate version (`git checkout --ours` / `--theirs`) or rebuild asset from source.
- **Submodules**: Resolve submodule commit pointer via `git diff --submodule` and submodule history.
- **Lockfiles**: Do not manually resolve JSON/YAML markers in package lockfiles. Re-derive them via the package manager (`npm install --package-lock-only`, `pnpm install --lockfile-only`, `cargo check`, `uv lock`).

Stage resolved files: `git add <files>`.

## 4. Validate

Run the validation suite determined by `--checks`:
- If `auto`: execute detected typecheck, tests, and linter.
- If `<command>`: execute the specified validation command.
- If any check fails, fix regressions caused by the resolution before proceeding.

## 5. Complete the operation, or loop

If `--no-continue` was specified:
- Report that all conflicts are resolved and files are staged; stop here.

If `--continue` is active (default):
- Execute the operation-specific continue command:
  - **Merge**: `git merge --continue` (or `git commit`)
  - **Rebase**: `git rebase --continue`
  - **Cherry-pick**: `git cherry-pick --continue`
- **Multi-stop rebases**: If git stops on a subsequent commit conflict, loop back to Step 1 and repeat until the rebase completes.
- **Operation Abort**: If the user decides the operation is invalid or if unresolvable contradictions occur, run the operation-specific abort command (`git merge --abort`, `git rebase --abort`, or `git cherry-pick --abort`) and verify the tree returns to clean pre-operation state.

## 6. Report

Summarize:
- Completed operation type (merge, rebase, cherry-pick)
- Each conflicting file, conflict type, and how intent was resolved
- Validation checks run and real outputs
- Current branch status and clean working tree verification

## Red flags

- Taking `--ours` or `--theirs` wholesale without reading both sides.
- Inverting intent during a rebase by misunderstanding reversed ours/theirs semantics.
- Hand-editing conflict markers in binary files or complex lockfiles.
- Leaving `<<<<<<<` or `>>>>>>>` markers in any committed file.
- Declaring done without running validation checks.
- Executing an abort without user instruction.
