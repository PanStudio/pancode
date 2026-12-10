# Panos operates its harness

Four on-demand skills through which Panos explains, checks and edits its own
PanCode harness strictly from live tool reads. No skill embeds a table of
models, routes, agents, tabs or keys; every fact comes from a tool call made in
the current turn.

```bash
pancode hub install plugin:panos-operates --user
```

| Skill | Live read | Covers |
| --- | --- | --- |
| `routing` | `context(scope="settings")`, `context(scope="plan")`, `context(scope="review")` | Explaining route resolution, checking setup health, choosing scope, and editing routes through `configure_pancode` |
| `team` | `agents(action="list")` | Explaining the session tree, applying the one-hop mail rule, and surfacing orphans to the operator |
| `tabs` | `terminal(action="list")` | Operating owned team tabs and panes versus operator-only rail actions |
| `keys` | `context(scope="keys")` | Teaching effective TUI keybindings including operator overrides |

The pack is under the PanCode License 1.0 and bundles no third-party code or data.
