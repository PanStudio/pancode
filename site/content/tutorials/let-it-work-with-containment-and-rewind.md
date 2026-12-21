Run `pancode doctor --verbose` and read the shell sandbox row. On a supported machine, `default` can contain eligible shell commands and snapshot workspace files before edits. The safety judge reviews calls outside containment; decisions it cannot make come back to you.

This guide shows how to check that setup, undo a change, and choose when to step up to `yolo`.

::: note Version scope
The sandbox needs bubblewrap on Linux; on macOS it uses an experimental `sandbox-exec` profile. Snapshots need a Git work tree. Native Windows has neither guarantee, so read what `doctor` reports on your host.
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

Plain `doctor` lists only the rows that need attention; `--verbose` prints every row. Look for the `shell sandbox` row. It names the backend and where contained commands may write. If no backend exists, commands outside the recognized set go to the judge and then to you, so the rest of this guide still holds with more questions.

A contained command can write the workspace, the scratch roots, `/tmp`, and a private tool cache. Your own `~/.cache` and `~/.npm` stay read-only. Credentials, credential variables, secret files such as `.env`, and the SSH agent are hidden, new local Unix sockets are refused, and the network stays on. A directory your scripts must always write belongs in `safety.scratchRoots`.

A secret path is also refused before any sandbox is involved. In the recording below, asked how many bytes `.env` holds, the agent tried `wc -c .env` with bash, and PanCode stopped it before it ran:

```text
rule: secret_path_bash
This is a hard block; confirmation cannot override it.
```

::: capture cast-sandbox
:::

### Give it a task and watch what happens

On a scratch branch, type this:

```text
Delete the build output directory, regenerate it, and run the project's test check. Report what you ran.
```

Workspace edits and contained commands run without a card. A delete inside the workspace runs after a snapshot is taken. Build output is usually gitignored, and a snapshot does not hold ignored files, so the build directory itself is not something `/rewind` can bring back. A push or a command that leaves the sandbox goes to the judge first.

### Undo it with /rewind

```text
/rewind
```

The list shows this session's snapshots, newest first, with how many files each differs by. `Enter` previews a restore before anything is written. Confirming takes one more snapshot, so the rewind itself can be rewound. `Esc` goes back without writing anything.

In the recorded session behind this guide, the regenerated build was gitignored and nothing tracked had changed, so the preview read:

```text
The workspace already matches this snapshot. Nothing would change.
```

It also said that gitignored files are never touched and that the Git index, `HEAD` and branches do not change.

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

::: result What you should see
Contained work runs without a card, and `/rewind` lists a snapshot from before the first change of the turn. This shows the controls work on your host. It does not show that the agent's change is correct, so review the diff and the check results.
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

After 600 tool calls since you last spoke, set by `safety.limits.autonomousToolCalls`, the session pauses after any in-flight batch completes until you continue. It is a soft cap and does not count `finish`.

Unconfined yolo is the skip-permissions mode for a container or another disposable environment: nothing asks, and commands run unsandboxed with your credentials. It takes effect only with `safety.yoloConfinement: unconfined` in your user settings and its own one-time acceptance. The footer shows which one is active.

Unconfined yolo ignores `safety.sandbox`: its commands run unsandboxed even when that setting is `required`. The setting still governs `default`, contained yolo and dispatched workers, so stay on contained yolo when commands must stay in the sandbox. `doctor` and the welcome screen say which applies.

::: compare
| | `default` | `yolo`, contained | `yolo`, unconfined |
| --- | --- | --- | --- |
| Shell commands | In the OS sandbox when a backend exists | As at `default` | Unsandboxed as you |
| Would-be approvals | Judge first, then you | Judge first, then refused back to PanCode | None |
| Metered pay-per-token calls | At `ask`: **Allow once** (one request or worker attempt) or **Allow for this session** (that connection) | Same at `ask` when attended; headless or unattended denies unless `allow` | Same at `ask` when attended; headless or unattended denies unless `allow` |
| Your questions | Wait, then resolve after the timeout | Answered at once | Answered at once |
| Workers | Own sandbox, asks go to the judge | Dispatched as at `default` | Own sandbox, run the yolo way in their scope |
| `/rewind` | Available | Available | Available |
:::

::: limits What this does not protect
- The sandbox contains `bash`, `run_script` and checks that run commands through `verify`. Typed `write` and `edit` calls follow the rules instead.
- Ignored files, untracked files over 16 MiB, and nested repositories are not in a snapshot.
- `/rewind` restores files. It never moves refs: it prints the commands that bring a moved branch back.
- The judge is a model. It can be wrong, and a route error means no verdict, so the call parks or is denied.
- Stronger isolation needs an external sandbox such as a container.
:::

::: next
- [Check a change against your repository](/tutorials/check-a-change-against-your-repository.html)
- [Tools and permissions](/docs/guide/tool-usage.html)
- [Keep a long coding task on track](/tutorials/keep-long-coding-tasks-on-track.html)
- [How protection works](/research/protection.html)
:::
