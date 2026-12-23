# Editors and other agents

Use supported agent connections and editor integrations.

## Bring an installed coding agent

Install and sign in to the coding agent's own CLI first. Then check whether PanCode can dispatch work to it:

```sh
pancode interop inspect --json
pancode configure --interop
```

In the terminal, `/hub interop` shows available connections. Supported managed modes vary by peer: Claude Code, Codex, OpenCode, GitHub Copilot, and the Antigravity CLI have ACP recipes; other peers may use a headless CLI.

- `/run <agent-id> <task>` uses a configured ACP connection; `/run acp:<id> <task>` names one explicitly.
- `/run --route <connection> <agent> <task>` uses a configured headless connection.

Managed ACP and headless runs record results in sealed run records. For a headless task, `--worktree` preserves a Git task branch for review; it does not confine the peer's filesystem or network access.

Check your user `settings.yaml` before you delegate edits. PanCode trusts user-defined `claude-code` and `codex-cli` connections to run their own tools by default. Set `trustedUnmediated: false` to refuse writes. For `opencode-cli` and `pi-cli`, writes require `trustedUnmediated: true`. Project settings cannot grant this trust.

## Delegate through a local sign-in

The Antigravity CLI (`agy`) is a built-in ACP peer with the id `antigravity`. Sign in with `agy`, add the connection with `pancode configure --interop`, then run `/run antigravity <task>`. PanCode uses the `agy` login already on the machine and needs `agy` 1.5.1 or later.

`agy` is also a fleet connection beside Copilot, Claude and Codex. Add it with `pancode configure`, **Add a connection**. Its models come live from your signed-in `agy`.

A read-only run needs `pancode-policy` or `deny-all` governance: `agy` stays in its default mode, PanCode denies every write and command, and the run stops immediately if `agy` switches modes. Panos chat on `agy` is not supported, and `agy` never runs on a remote fleet host.

A dispatch can name a model and a thinking level, and a `<model>-<level>` id selects both. When `agy` does not offer the choice, the run fails and lists the values it does offer. A question from `agy` appears as a card headed "Delegated agent"; with no operator attached, it is cancelled.

A steer reaches `agy` as its own prompt while the turn keeps running. When the `agy` quota runs out, the run fails with the reset time and the retry moves to another connection. PanCode judges each `run_command` and `run_workflow` call by the command it runs.

## Review resources from another agent

Check what PanHub can import before adopting a plugin from another agent. Unsupported components stay out of the import.

Run `pancode interop adopt <host> --dry-run`, for example with `claude-code`, `codex`, or `copilot`, to see the plan. Run it again without `--dry-run` to approve it into user scope, or add `--project`. In the terminal, `o` in `/hub` opens the same review.

## Connect an ACP frontend

To use PanCode from an editor that speaks the Agent Client Protocol (ACP), point the editor's ACP agent entry at `pancode acp`. The editor then exchanges JSON-RPC with that process over stdio, with session listing, resume, fork, modes, and model selection.

```sh
pancode acp --cwd /path/to/project
```

These launch options are the operator's limits; a client can narrow them but never widen them:

| Option | Effect |
| --- | --- |
| `--cwd PATH` | Pins the workspace. Without it, the editor's first session request selects it. |
| `--permission-timeout MS` | Longest wait, in milliseconds, for one permission answer from the editor; defaults to `integrations.externalAgents.defaults.permissionTimeoutMs`, 120000. |
| `--autonomy LEVEL` | The highest autonomy any session may use, `default` or `yolo`; it never raises your configured level. |
| `--allow-tools NAMES` | Limits the session's tools to these comma-separated names, as `pancode run` does; `none` disables all. |
| `--delegate-tools NAMES` | Limits the tools the session's dispatched workers may hold. |
| `--read-only` | Holds every session at the read-only ceiling. No file outside PanCode's own home changes. |

`pancode acp auth login` opens the interactive Quick Connect setup, so an editor's terminal sign-in step can create a connection. Stdout carries only protocol messages; diagnostics go to stderr.

For a read-only account of session and run states, use `pancode acp --guardian --grant-file <path>`. The observer receives no task text and cannot control the sessions. Delete the grant file to stop access.

<div id="pi-libraries-and-the-optional-cli"></div>

## Use a headless worker

PanCode uses `@earendil-works/pi-ai` for provider adapters and `@earendil-works/pi-tui` to render the terminal. Neither gives you the separate `pi` command. To use it as a worker, install the CLI, sign in and configure a `pi-cli` connection.
