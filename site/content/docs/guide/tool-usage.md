# Tools and permissions

Read, search, edit, and run commands with PanCode's repository tools.

## Ask for a bounded change

Name the files or behavior to change, what must stay the same and the project check that should pass:

> Fix the parser's handling of empty input. Keep the public API unchanged, add the relevant regression test, and run the project's test check. Show the diff and result.

Open `/views` to check what ran. Review the diff before you commit. The `git` tool follows the same approval rules as the corresponding shell command.

## Understand permission requests

`default` lets Panos edit workspace files. In a Git work tree PanCode takes a snapshot before the first change of a turn. Use `/rewind` to preview a restore. On Linux and WSL 2, check `pancode doctor --verbose` for a working shell sandbox.

Before asking you to approve a command, the safety judge compares it with your request. PanCode asks you if the judge cannot decide or the decision is yours alone.

Use `yolo` for unattended work. It is contained by default, so the sandbox, snapshots, and safety judge work as at `default`, and a call that would have asked you is refused back to PanCode. It needs a one-time acceptance. Set the level in Settings, with `--autonomy`, or with the leader key.

Unconfined yolo is the skip-permissions mode for a container or another disposable environment. Commands run unsandboxed as you, and only the built-in prohibitions, approved project rules and run limits still apply. It takes effect only with `safety.yoloConfinement: unconfined` in your user settings and its own one-time acceptance. See [the containment tutorial](/tutorials/let-it-work-with-containment-and-rewind.html).

Check the command and working directory before approving. **Effect** explains what the command does. If you leave the card unanswered for `safety.unattendedAfterMs` (5 minutes by default), PanCode denies the request and continues the turn.

Asking for a plan or saying “do not edit” guides the task; it does not establish a technical read-only boundary. Use the explicit tool restrictions or read-only dispatch options when you need that boundary.

## Metered API calls

`safety.meteredCalls` (`ask` by default, `allow`, or `deny`) guards spend on metered pay-per-token connections. Attended sessions prompt with **Allow once**, **Allow for this session**, or **Deny**, including under `yolo`. **Allow once** covers one request or worker attempt and prompts again next time; **Allow for this session** approves that connection for the rest of the session.

Headless and unattended runs deny metered calls unless you set `safety.meteredCalls: allow` in user settings; project layers are ignored. View priced spend by connection and model in the `/usage` Session tab, `/usage session`, and stop notices.

Subscriptions are not metered. Local-native servers and declared free routes are not metered unless the connection declares positive pricing rates.

## What the sandbox hides

A sandboxed command writes only to your project, the temp directories, your scratch roots, a private tool cache and the repository's Git data.

In a task worktree, checks can only read the shared Git directory. A check that runs `git fetch` there will fail.

The sandbox hides SSH keys, cloud and code-host logins, registry tokens and untracked secrets such as `.env`. It removes credential variables. Never commit a secret: the sandbox can read files already in Git.

A push or a publish needs those credentials, and a cluster scheduler command needs a host daemon the sandbox blocks. Each leaves the sandbox only once the safety judge or you allow it.

## Verify using your project's checks

Ask PanCode to discover available checks, then run the relevant one with `verify`. It uses declared scripts and supported build/CI definitions rather than treating arbitrary output as a test result.

> Discover this project's verification checks. Run the test check through verify and report the exit status, failures, and anything you could not check.

The agent can end a turn by declaring `done`, `partly_done` or `not_done` with `finish`, alongside its limitations. PanCode records that claim beside its own assessment. A `done` with unvalidated changes, a failing check or an open task is assessed as partly done, shown as `declared done, assessed partly done`.

On the desktop, the Session column's **Artifacts** card lists tool output and session records, and **Changes** lists the files a turn changed. In the terminal, use `/views` to browse artifacts and run records.

For checks that must accompany specific changes, add a [project quality policy](/docs/guide/quality-policy.html). For a worked example, follow [the temperature-calibration tutorial](/tutorials/temperature-calibration.html).

## How tools reach the model

Panos can call tools such as `read`, `edit`, `bash` and `verify` directly. For other tools, `gateway` lets Panos look up the arguments and make the call. A worker gets only the tools its agent definition allows.

Reading tools limit each result and share a budget for the turn. A cut result ends with one notice line showing how much was returned and the exact argument for the next page.

When the cap cut content that was already collected, the notice also names a read-only overflow copy in PanCode's state directory, outside your workspace. The permission rules above apply to every tool, whether it is attached or reached through `gateway`.

## Limit what the agent may use

Run `pancode --allow-tools read,grep,find,ls` to limit the main agent to those tools, and `--delegate-tools` to limit its workers. Both take a comma-separated list or `none`. A prompt, skill or worker recipe can narrow these limits but never widen them. `/views` shows what the tools produced, including the full output when PanCode saved a copy.

The full guide lists every tool and its limits. Developers can read [how the prompt and tool surface are assembled](../architecture/prompt-envelope-and-tools.md).
