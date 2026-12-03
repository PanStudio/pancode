# Editors and other agents

Use supported agent connections and editor integrations.

## Bring an installed coding agent

PanCode can dispatch a focused task to a configured coding peer or open an interactive handoff pane. Install and authenticate that peer's own CLI first, then inspect what is available:

```sh
pancode interop inspect --json
pancode configure --interop
```

In the terminal, `/hub interop` shows available connections. Supported managed modes vary by peer: Claude Code, Codex, OpenCode, GitHub Copilot, and the Antigravity CLI have ACP recipes; other peers may use a headless CLI or a pane.

- `/run <agent-id> <task>` uses a configured ACP connection; `/run acp:<id> <task>` names one explicitly.
- `/run --connection <connection> <agent> <task>` uses a configured headless connection.
- `/panes peer [--cwd <path>] <agent> [brief]` opens an interactive pane beside the conversation.

Managed ACP and headless runs record results in sealed run records. A pane is an interactive handoff and does not produce a run record. For a headless task, `--worktree` preserves a Git task branch for review; it does not confine the peer's filesystem or network access.

A peer that runs its own tool loop is refused write-capable work unless you trust it with `trustedUnmediated: true` in your user settings: on the connection for a headless peer, or on its external-agent entry for an ACP peer.

## Delegate to the Antigravity CLI

The Antigravity CLI (`agy`) is a built-in ACP peer with the id `antigravity`. Sign in with `agy`, add the connection with `pancode configure --interop`, then run `/run antigravity <task>`. PanCode uses the `agy` login already on the machine and needs `agy` 1.5.1 or later.

Since 0.9.6 `agy` is also a fleet connection, beside Copilot, Claude and Codex. Add it with `pancode configure`, **Add a connection**. Its models come live from your signed-in `agy`.

Only workers that edit the workspace run on it: the role map binds tester, coder, documenter, wiki-writer and git-master, and you can bind wiki-repair or your own workspace-edit recipe by hand. Panos chat on `agy` comes in a later release, so set up a chat connection first. The connection is never the fleet default and never runs on a fleet node.

Before it starts `agy`, PanCode resolves the profile folders and the recognized sign-in files in them, when present. Where the system has Unix user IDs, each must belong to you and no one else may write it; Windows has no user ID to compare, so that part does not run there. It reads metadata only and was verified on Linux. PanCode never reads `agy`'s credentials.

A dispatch can name a model and a thinking level, and a `<model>-<level>` id selects both. When `agy` does not offer the choice, the run fails and lists the values it does offer. A question from `agy` appears as a card headed "Delegated agent"; with no operator attached, it is cancelled.

A steer reaches `agy` as its own prompt while the turn keeps running. When the `agy` quota runs out, the run fails with the reset time and the retry moves to another connection. PanCode judges each `run_command` and `run_workflow` call by the command it runs.

## Review resources from another agent

PanHub can discover supported foreign resources and review their origin, scope, trust, and actual availability before adoption. It identifies unsupported components rather than treating an entire foreign package as compatible.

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

`pancode acp auth login` opens the interactive Quick Connect setup, so an editor's terminal sign-in step can create a connection. Stdout carries only protocol messages; diagnostics go to stderr. The [ACP protocol reference](../architecture/acp.md) covers capabilities, authentication, permissions, and telemetry in detail. Consult the full guide for peer-specific setup and for installing PanCode's portable skills and plugins in other agents.

## Pi as a peer and library dependency

PanCode is a full agent harness with its own agent loop, session spine, permissions, workers, run records, and local model server adapters. It depends on `@earendil-works/pi-ai` for provider adapters and `@earendil-works/pi-tui` for terminal rendering, pinned to exact versions like any other dependency. PanCode bundles its patched copy of `pi-tui` so an npm install needs no patch step.

Pi's coding agent is also a delegation peer. With the `pi` command installed and signed in, a connection on the `pi-cli` runtime runs headless worker tasks under Pi's own login. Like other peers that run their own tool loop, it needs `trustedUnmediated: true` on the connection before it may take write-capable work. Developers upgrading `pi-ai` or `pi-tui` can read the [Pi library boundary](../architecture/pi-boundary.md).
