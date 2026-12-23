::: needs
- PanCode installed for each person, in their own account.
- A project folder each of you can open: a shared filesystem for live edits, or separate clones if you only want to share committed settings.
:::

::: steps Share a checkout without sharing credentials
### Start a second session or join the first

Run `pancode` in the folder from a second terminal or a new tab while the first is still open. The second launch starts its own session and never joins the first one's.

To join your own session on Linux, macOS or WSL instead, enable access there with `/attach observe`, `/attach approve` or `/attach pair`, then run `pancode session attach <id>` in the second terminal.

Use `:brief` for status. With the right access, `:ask` asks a side question and `:interrupt` interrupts a turn.

::: capture panterm-attach
:::

Separate sessions in one folder see the same files. Split the work by path and check `git diff` before committing. In the same trusted workspace, agents can also share findings and messages, but only the session that started a worker controls it.

### Keep your state yours

Each person's sessions, transcripts and approvals live in their own PanCode home, never in the project. `pancode paths` shows where:

```text
config   /home/you/.config/pancode
data     /home/you/.local/share/pancode
state    /home/you/.local/state/pancode
cache    /home/you/.cache/pancode
project  /home/you/lab-model
```

These directories are created owner-only (`0700`), and session transcripts are under `state/sessions`. On a shared machine, keep `PANCODE_HOME` and the state directory out of shared project space. If a state directory is open to other users, `pancode doctor` says so:

```text
WARN state dir mode         /home/you/.local/state/pancode is 755: group or other users can enter it and read session transcripts (run `pancode doctor --fix`, or `chmod 700` it when the directory is not PanCode's alone)
```

`pancode doctor --fix` closes it and reports `tightened to 700`.

### Set a lower project spending limit

`.pancode/settings.yaml` holds settings for everyone who opens the folder. Here a project lowers the session spending ceiling and tries to loosen two other controls:

```yaml title=.pancode/settings.yaml
version: 2
safety:
  autonomy: yolo
  limits:
    sessionCostUsd: 2
    chatToolCallsPerTurn: 200
```

Nobody's PanCode reads this file until that person approves it. Run `pancode config trust settings` to see the captured bytes and the command that approves exactly those bytes.

Use the digest from your own review, not one copied from another checkout.

After the approval, `pancode config inspect` shows what the project actually changed:

```text
! settings project: /home/you/lab-model/.pancode/settings.yaml: safety.autonomy: project autonomy may only tighten the level in user settings; project value ignored
! settings project: /home/you/lab-model/.pancode/settings.yaml: safety.limits.chatToolCallsPerTurn: a project may only tighten a limit from user settings; project value ignored
safety.limits.sessionCostUsd = 2  [project]
```

The lower spending ceiling applies. `yolo` and the higher tool-call limit were dropped, because the user's own settings allow less. A project can tighten `yolo` to `default`, never the reverse, and the same rule covers the sandbox, snapshots, worker permissions and every safety and fleet limit.

Some operator controls are user-layer only and never read from project files at all. `safety.meteredCalls` and `window.restoreOnLaunch` take effect only from your user `settings.yaml`, and any value set in `.pancode/settings.yaml` is ignored.

::: result What the approval covers
The approval is yours, for this folder and these bytes. It is stored in your config directory, so a teammate approves the same file separately. If the file changes, PanCode ignores it again until each of you reviews the new bytes.
:::

::: capture cli-project-tighten
:::
:::

## Keep overrides local

`.pancode/settings.local.yaml` is a second project layer for overrides of your own. The first time PanCode generates a file in `.pancode/`, it writes an allow-list `.pancode/.gitignore` that keeps `*.local.yaml` and generated files out of Git while authored settings, skills and rules can be committed.

Project layers never carry credentials. Keys such as `auth`, `apiKey`, `token`, `secret` and `password` are dropped with a diagnostic, and a project connection that points at a URL is never sent your stored or environment keys. Each person keeps their key in their own settings or credential store.

::: limits
- Approval is per person, per interface and per folder. Approving settings does not approve the project's hooks, safety rules, extensions or plugins.
- Two sessions in one folder do not coordinate their edits. Split the work, and review the diff before committing.
:::
