# Sandbox and safety

What a sandboxed command may do, what it hides, and when PanCode asks you.

## Check your machine first

Run `pancode doctor --verbose` to see `shell sandbox` even when it is healthy. `OK` means containment is available; `WARN` means commands run uncontained and more calls ask for approval. Linux and WSL2 use bubblewrap. The macOS `sandbox-exec` profile is unverified on a real Mac. Native Windows has no command sandbox.

Then work at the `default` level. In your request, name anything that reaches beyond the project, such as "push the branch when the tests pass".

## What a sandboxed command may do

A sandboxed command can read your files and reach the network through PanCode's egress proxy (`safety.egress.main`, `proxied` by default; worker shell egress defaults to `off`). It writes only to the project, temp directories, `safety.scratchRoots`, a private tool cache and repository Git data.

Git hooks and Git config stay read-only, because they run later outside the sandbox.

## What the sandbox hides

The command cannot read SSH and GPG keys, the SSH agent, cloud and cluster logins, code-host and registry tokens, password stores, browser profiles, shell histories or other agents' logins. Secret files in the project, such as `.env` and `*.key`, are hidden too. Variables whose names or values look like credentials are removed. List one a build needs in `safety.sandboxPassEnv`.

## Commands that leave the sandbox

`git push`, `gh`, cloud CLIs, `ssh`, publishing commands and the Slurm, PBS, LSF and Flux clients need your credentials, so they run outside the sandbox. At `default` the safety judge reviews each one against your own messages first, and you are asked when it has no verdict. Contained yolo runs one only when your message names it.

## Stricter or looser

`safety.sandbox` is `auto` by default. `required` refuses workers' commands on a machine without a sandbox; `srun`, `salloc` and `flux` then stay inside it. `off` never sandboxes. Unconfined yolo, for containers only, runs commands as you with your credentials, whatever `safety.sandbox` says.

A short floor holds at every level. It blocks wiping `/`, your home directory or a system tree, formatting disks, and writes into PanCode's own settings and credentials. The floor also reads shell scripts run by path or `source`.

A change only you may make, such as project trust, is refused with a message that sends the agent to you.

## Metered API call approval

`safety.meteredCalls` (`ask` by default, `allow`, or `deny`) guards metered pay-per-token connections. Attended sessions prompt with **Allow once**, **Allow for this session**, or **Deny**, even under `yolo`. **Allow once** covers one request or worker attempt and prompts again next time; **Allow for this session** approves that connection for the rest of the session.

Headless and unattended runs deny metered calls under `ask` unless you set `safety.meteredCalls: allow`. Only user settings control this key; project settings are ignored. View priced spend breakdowns in the `/usage` Session tab, `/usage session`, and stop notices.

Subscriptions are not metered. Local-native servers and declared free routes are not metered unless the connection declares positive pricing rates.

## Project configuration and /trust

A repository's own PanCode settings, safety rules, hooks and packages are ignored until you approve their exact contents. A card lists them when you open the project, and `/trust` reopens it. Even approved, project settings can only make PanCode more careful: they cannot raise the autonomy level, loosen the sandbox, raise limits or carry credentials.
