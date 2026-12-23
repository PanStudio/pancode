# Sandbox and safety

What a sandboxed command may do, what it hides, and when PanCode asks you.

## Check your machine first

On Linux and WSL 2, check that bubblewrap works before relying on the OS sandbox:

```sh
pancode doctor --verbose
```

Find `shell sandbox`. `OK` means the sandbox is available. If you see `WARN`, do not count on isolation. Use a separate container if you need it. Native Windows has no command sandbox.

Then work at the `default` level. In your request, name anything that reaches beyond the project, such as "push the branch when the tests pass".

## What a sandboxed command may do

A sandboxed command can read your files and reach the network through PanCode's egress proxy (`safety.egress.main`, `proxied` by default; worker shell egress defaults to `off`). It writes only to the project, temp directories, `safety.scratchRoots`, a private tool cache and repository Git data.

Git hooks and configuration stay read-only. A check in a task worktree also has read-only access to the shared Git directory. Run `git fetch` before starting the task, not in the check.

## What the sandbox hides

The sandbox hides SSH and GPG keys, the SSH agent, cloud and cluster logins, code-host and registry tokens, password stores, browser profiles, shell histories and other agents' logins. It also hides untracked secrets such as `.env` and `*.key`. A clean file tracked by Git stays readable.

PanCode removes variables whose names or values look like credentials. If a build needs one, list it in `safety.sandboxPassEnv` in your user settings.

## Commands that leave the sandbox

`git push`, `gh`, cloud CLIs, `ssh`, publishing commands and the Slurm, PBS, LSF and Flux clients need your credentials, so they run outside the sandbox. At `default` the safety judge reviews each one against your own messages first, and you are asked when it has no verdict. Contained yolo runs one only when your message names it.

## Set a sandbox policy

`safety.sandbox` is `auto` by default. `required` refuses workers' commands on a machine without a sandbox; `srun`, `salloc` and `flux` then stay inside it. `off` never sandboxes. Unconfined yolo, for containers only, runs commands as you with your credentials, whatever `safety.sandbox` says.

At every level PanCode blocks wiping `/`, your home directory or a system tree, formatting disks, and writes into PanCode's own settings and credentials. PanCode also checks shell scripts run by path or `source`.

A change only you may make, such as project trust, is refused with a message that sends the agent to you.

## Metered API call approval

`safety.meteredCalls` (`ask` by default, `allow`, or `deny`) guards metered pay-per-token connections. Attended sessions prompt with **Allow once**, **Allow for this session**, or **Deny**, even under `yolo`. **Allow once** covers one request or worker attempt and prompts again next time; **Allow for this session** approves that connection for the rest of the session.

Headless and unattended runs deny metered calls under `ask` unless you set `safety.meteredCalls: allow`. Only user settings control this key; project settings are ignored. View priced spend breakdowns in the `/usage` Session tab, `/usage session`, and stop notices.

Subscriptions are not metered. Local-native servers and declared free routes are not metered unless the connection declares positive pricing rates.

## Project configuration and /trust

Open `/trust` to review the project's settings, hooks and packages. Approval covers the exact contents you reviewed. Project settings cannot raise autonomy, loosen the sandbox, raise limits or carry credentials.

Unapproved [information-flow rules](/docs/guide/information-flow.html) can still block transfers. Run `pancode config trust safety` to review the policy before approving it.
