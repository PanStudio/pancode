::: note Where isolation is available
Use Linux or WSL 2 with working bubblewrap for the OS sandbox. File snapshots need a Git work tree. Check both before giving Panos a task.
:::

::: needs
- PanCode installed, with a connected model.
- A Git repository you can experiment in, with a clean working tree.
:::

::: steps Contain, run and undo a task
### Check what this host can contain

```sh
pancode doctor --verbose
```

Find `shell sandbox`. If you see `WARN`, stop here if the task requires isolation. A sandboxed command can write in the project, temporary directories and a private tool cache. Put extra writable directories in `safety.scratchRoots`. The main shell uses a network proxy by default; worker shells default to no network access.

PanCode also checks for secret paths before a command runs. A request to read `.env` can fail with `rule: secret_path_bash`. Keep secrets out of Git: the sandbox does not hide clean tracked files.

::: capture cast-sandbox
:::

### Give it a task and watch what happens

On a scratch branch, choose a tracked file and ask for a change you can recognize:

::: prompt Ask Panos
Add a sentence to README.md explaining how to run this project's test check. Run that check and show me the diff. Do not commit.
:::

Check `git diff` in another terminal. If the only edits were to ignored build files, there will be nothing to restore.

### Undo it with /rewind

```text
/rewind
```

The list shows this session's snapshots, newest first, with how many files each differs by. `Enter` previews a restore before anything is written. Confirming takes one more snapshot, so the rewind itself can be rewound. `Esc` goes back without writing anything.

Check `git diff` again. The restore changes files, not the Git index, `HEAD` or branches.

### Tell the judge about your machine

The judge reads your typed messages and the proposed call. It never reads the agent's reasoning or tool output, so text in a file cannot argue past it. Name what is yours in your user settings, the `settings.yaml` file in the folder that `pancode paths` prints on its `config` line:

```yaml title=settings.yaml
safety:
  judge:
    environment:
      - "Shared cluster; /scratch/$USER is mine to create and delete in."
    allow:
      - "restarting the dev containers this project's compose file defines"
```
:::

::: capture cast-let-it-work
:::

## What still reaches you

Some decisions never go to the judge: `ask_user` questions, PanCode's own settings, a plan-scale dispatch, and a model edit of project settings. On an approval card, `Alt+C` copies the command with secrets redacted, and session-lasting approvals open a review confirmation before allowing.

An approval card nobody answers within `safety.unattendedAfterMs` (5 minutes by default) is denied, never approved, and the turn continues. An unanswered question closes with no answer and no option picked, and `/decisions` shows what happened.

Metered pay-per-token routes require consent under `safety.meteredCalls` (default `ask`, user settings only; project layers are ignored), even under `yolo`. Subscription seats are not metered, and local-native runtimes or declared free routes are exempt unless the connection declares positive pricing rates.

In attended sessions, **Allow once** covers one request or worker attempt and prompts again next time, while **Allow for this session** approves that connection for the rest of the session. Headless runs deny metered calls unless set to `allow`. Inspect priced spend in `/usage`'s **Session** tab or `/usage session`.

## When to use yolo

`yolo` is for long jobs you leave running: nothing waits for you. It is contained by default. The sandbox, snapshots, and safety judge work as at `default`, and a call that would have asked you is refused back to PanCode, so the job keeps going without it.

```sh
pancode --autonomy yolo
```

The first interactive activation shows a one-time acceptance card, and yolo is refused as root outside a detected container. A short floor still blocks deleting your home directory or a system tree, `mkfs`, writes to a block device, fork bombs, and reads of PanCode's credential store. Your project's approved rules and the run's ceilings also hold. Snapshots stay on.

If the session hits `safety.limits.autonomousToolCalls`, it pauses after the current batch. Check the work before asking Panos to continue.

Leave `safety.yoloConfinement` at its default. The `unconfined` option runs commands as you, with your credentials, even when `safety.sandbox` is `required`. Reserve it for disposable environments.

::: limits What this does not protect
- The sandbox contains `bash`, `run_script` and checks that run commands through `verify`. Typed `write` and `edit` calls follow the rules instead.
- Ignored files, untracked files over 16 MiB, and nested repositories are not in a snapshot.
- `/rewind` restores files. It never moves refs: it prints the commands that bring a moved branch back.
- The judge is a model. It can be wrong, and a route error means no verdict, so the call parks or is denied.
- Stronger isolation needs an external sandbox such as a container.
:::
