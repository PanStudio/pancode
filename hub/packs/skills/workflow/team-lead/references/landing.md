# Index-Free Landing and Closeout

Only the integration owner lands onto the target branch. Require acceptance evidence and every blocking `HOLD` cleared for the exact lane head SHA before starting.

## 1. Record exact SHAs

```sh
TARGET_BRANCH="<target>"
TARGET_SHA="$(git rev-parse "$TARGET_BRANCH")"
LANE_SHA="$(git rev-parse "<lane-branch>")"
```

Confirm `<lane-sha>` matches the SHA verified in your diff review and in the reviewer's `PASS` verdict.

## 2. Trial merge in a detached worktree

Skip this step when the target still sits at the lane's base: the lane head is the merged tree and its checks stand.

Never merge directly inside a shared checkout where another session may have a dirty index. Test the integrated tree in a disposable detached worktree with `TMPDIR` outside the repository:

```sh
TRIAL_DIR="$SCRATCH_ROOT/trial-<lane>"
git worktree add --detach "$TRIAL_DIR" "$TARGET_SHA"
git -C "$TRIAL_DIR" merge --no-ff --no-edit "$LANE_SHA"
```

If the trial merge conflicts, stop, remove the trial worktree (`git worktree remove --force "$TRIAL_DIR"`) and send the conflict back to the lane or interview the operator. Never resolve conflicts silently.

Run the smallest discriminating checks inside `$TRIAL_DIR` with `TMPDIR="$SCRATCH_ROOT/tmp"`. Record the exit codes. If any check fails, remove the trial worktree and leave the target untouched.

Remove the trial worktree once checks pass:

```sh
git worktree remove "$TRIAL_DIR"
```

## 3. Build the merge commit without touching the shared index

Compute the merged tree cleanly in the object store, create the merge commit with both exact parents (target first, lane second) so lane commits and authorship survive intact, and advance the target branch strictly by fast-forward:

```sh
TREE="$(git merge-tree --write-tree "$TARGET_SHA" "$LANE_SHA")" || exit 1
```

Stop immediately if `git merge-tree` exits non-zero (conflict). Otherwise commit the tree:

```sh
MERGE_SHA="$(git commit-tree "$TREE" -p "$TARGET_SHA" -p "$LANE_SHA" -m "Merge <lane-branch> into $TARGET_BRANCH")"
```

Confirm `$TARGET_BRANCH` is checked out here and still sits at `$TARGET_SHA`:

```sh
test "$(git rev-parse --abbrev-ref HEAD)" = "$TARGET_BRANCH"
test "$(git rev-parse "$TARGET_BRANCH")" = "$TARGET_SHA"
```

If the target moved while you ran the trial, do not force or reset it; re-run Steps 1 through 3 against the new target head. When it still matches, advance by fast-forward in the target checkout (or use `git update-ref "refs/heads/$TARGET_BRANCH" "$MERGE_SHA" "$TARGET_SHA"` if `$TARGET_BRANCH` is not checked out):

```sh
git merge --ff-only "$MERGE_SHA"
```

Never `git reset`, never `git stash` another session's work and never squash away the lane's commit authorship.

## 4. Verify integrated bytes

Confirm `git rev-parse HEAD` equals `$MERGE_SHA`, then rerun the discriminating check on the integrated bytes. Report the landed `$MERGE_SHA` and check output separately from the lane's own pre-land evidence.

## 5. Close the lane immediately

Close every lane resource as soon as the merge lands so tabs, worktrees and stale branches do not accumulate. Run each shell cleanup step as its own command instead of bundling deletions into one compound call:

1. **Terminal tab**: in PanCode, `terminal` `action="close", name="<lane>"` (or close the isolated tmux window).
2. **Worktree**: `git worktree remove <worktree-path>` (never `rm -rf`).
3. **Branch**: `git branch -d <lane-branch>` (safe delete proves it is merged).
4. **Scratch**: stop any background processes started for the lane and remove individual files you created (`rm -f <file>` / `rmdir`), never `rm -rf` on a shared scratch parent. If a safety guard blocks a deletion, stop and report the exact command to the operator rather than retrying.

## 6. Handoff record (when lanes remain open)

When handing off mid-effort, record:

- Target branch and current SHA.
- Each active lane: name, `session:<id>`, tab name, branch, worktree path, open task ids and unresolved `HOLD` items.
- Decisions taken alone (`assumed` or logged via `decide`) and any open operator asks.
