# Files and terminal panes

Attach files and open companion terminal panes.

## Add a file browser or companion shell

Keep a dedicated file browser tab, logs, a shell, an extension, or an installed coding agent alongside the conversation.

Bare `pancode` in an interactive terminal opens its own private pane host with no question to answer. The host is a pinned copy of **Herdr** that the installer provisions. When the host is not installed, PanCode starts in the plain terminal without a notice, and `/panes`, `/files`, and Alt+E name `pancode panes install`.

After an npm or bun install, add the pane host yourself. The file browser is a separate install either way:

```sh
pancode panes install
pancode programs install yazi
```

For the files pane, also enable it in your PanCode settings:

```yaml
interface:
  panes:
    files:
      enabled: true
```

Check `pancode doctor` if the host or files engine is unavailable.

## Use the files pane

`/files` or **Alt+E** opens the file browser and gives it keyboard focus. Select a file and press **Ctrl+Y** to insert it as an `@file` mention and return focus to PanCode. `/files` or Alt+E then hides the pane: the browser keeps running and keeps its directory. Press the key twice quickly, or run `/files close`, to end it.

## Files tab and extension dock

The dedicated `files` tab (**Alt+E**) and the `extension` dock below the conversation hide into a parked tab instead of closing, and a second press within a moment closes one. **Alt+W** (Agents hub) and **Alt+K** (Board panel) run directly inside PanCode in any terminal, with or without panes.

An installed extension can open its own pane below the conversation, in the `extension` dock. The music extension pack, installed with PanCode, plays focus radio there with `/music` or **Alt+A**.

| Command | Companion pane |
| --- | --- |
| `/panes open shell` | A login shell in the workspace |
| `/panes open logs` | The newest dispatched run's event journal |
| `/panes peer <agent> [brief]` | An interactive coding-agent handoff |

A session started inside tmux, Zellij, screen or your own Herdr stays in the plain terminal without panes. Inside your own Herdr it reports its state and session to that Herdr's pane. For editor and agent connections, see [interoperability](/docs/guide/interop.html).
