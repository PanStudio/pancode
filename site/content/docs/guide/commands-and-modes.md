# Commands and shortcuts

Navigate the terminal, choose models, and control a session.

## Launch and inspect

| Command | Use it to |
| --- | --- |
| `pancode` | Open the terminal in your project |
| `pancode configure` | Connect a model with Guided setup |
| `pancode routes` | Inspect, explain, edit, and plan model-role routes |
| `pancode doctor` | Check installation and connections |
| `pancode upgrade` | Update PanCode |
| `pancode --help` | See installed commands; `--help --all` lists every command path |
| `pancode --resume` | Pick an earlier session to reopen; `--continue` opens the latest |
| `pancode session history` | List saved sessions from the shell |
| `pancode config get <path>` | Read one setting; `config set` and `config unset` change it |
| `pancode gui --open` | Open the web workspace on this machine |

For a single task without the interactive interface:

```sh
pancode run --read-only --cwd /path/to/project "Explain this project's test setup."
```

`--read-only` enforces the no-edit rule; a prompt alone does not. Add `--output-format json` for one result, `--output-format stream-json` for events, or `--allow-tools <names>` to limit the available tools.

## Everyday terminal commands

| Command | What it opens or does |
| --- | --- |
| `/help` | Commands and effective keybindings |
| `/tour` | Replay the four-step onboarding tour (`Meet Panos`, `Models and routes`, `Approvals`, `Where to go next`; interactive terminal only) |
| `/model` | Choose a chat model. Press `s` to assign it to other jobs too |
| `/routes` | Open **Who does what**. Use **Tab** for this session, this folder or everywhere. `/routes use <set>` changes the active Setup for this session |
| `/arena` | Give several models the same task and compare their changes without seeing their names |
| `/climb` | Improve a number your check prints, starting each round from the last winner |
| `/cwd` | Change working folder; completes folders from the opt-in Home map (`context.homeMap.enabled`) |
| `/settings` | Settings, grouped by area |
| `/config` | Connections in Settings; **Add a connection** runs setup inside the session |
| `/hub` | PanHub: skills, prompts, agents, playbooks, plugins, and extensions |
| `/context` | Context usage, context board (`/context board`), and pending handoffs |
| `/usage` | Session usage and supported subscription quotas |
| `/memory` | Task memory bank, review queue, and diagnostics; `/remember` and `/forget` edit stored memory directly |
| `/rewind` | Preview and restore this session's file snapshots |
| `/rename [name]` | Name the session so `/resume` can find it |
| `/fork [name]` | Fork from an assistant turn into a new session, optionally named |
| `/loop <interval> <task>` | Repeat a task on an interval as a bounded job; bare `/loop` lists jobs and `/loop cancel` ends one, or the only one running |
| `/reload` | Reload settings, PanHub packs, and extension runtimes |
| `/restart` | Save the session and restart into it |
| `/resume` | Previous conversations; `/resume <id>` reopens one directly |
| `/tree` | Conversation history and branches |
| `/new` | A fresh conversation |
| `/views` | Artifacts and recorded results |
| `/trust` | Review the project's own PanCode configuration and decide whether to activate it |
| `/poll <n> <question>` | Ask 2 to 5 independent agents the same question and see how they vote |
| `/report` | Draft one or more reports; `/report send <id...>`, `/report send --all`, or bare `/report send` opens batch review (`pancode report send --all` from the shell) |

Familiar names work as aliases: `/clear` is `/new`, `/exit` is `/quit`, `/undo` is `/rewind`, `/cost` and `/status` open `/usage`, `/login` opens connections, and `/init` writes a project handbook. A mistyped command names the closest one and keeps your draft.

## A few keys to remember

Alt+letter runs a PanCode action, and **Ctrl+G** then the same letter runs it in any terminal, including ones that intercept Alt. The menu also lists a few actions with no Alt key; arrows and Enter work too, and Esc closes it. On an empty composer, `?` shows the keys; `/help` shows every binding, custom ones included.

| Default key | Action |
| --- | --- |
| Enter | Send; while running, queue the message for the next pause between tool calls |
| Ctrl+J | Insert a newline |
| Alt+S | Send now: interrupt the run and submit the draft |
| Alt+Q | Open the queue to reorder, edit, or remove waiting messages; `a` puts them all back in the draft |
| Alt+M | Open the model picker |
| Alt+L | Open PanHub |
| Ctrl+Shift+B | Show or hide the sidebar in the PanCode window |
| Alt+I | Open the Panes & Tabs manager in the PanCode window |
| Ctrl+click | Open OSC 8 hyperlinks and plain `http://`/`https://` URLs in fullscreen chat (rejoins wrapped URLs; refuses unsafe schemes) |
| Alt+O | Cycle the output detail level |
| Alt+1 to Alt+5 | Switch to the Chat, Agents, Tasks, Board, or Views panel; the open panel's own key returns to Chat |
| Alt+U | Open or close the one-page dashboard |

Ctrl+C closes an active overlay or cancels a running turn. When idle with no queued messages, two presses within 3 seconds exit; the first press keeps your draft.

To change when a queued message arrives, open the queue with **Alt+Q**. Press `t` to switch between the next pause and the end of the turn.

For an immediate course correction, type it in the composer and press **Alt+S** (or **Ctrl+G s**). Work already completed remains in the session record.

A clean exit prints a summary of the session and the `pancode --resume <id>` line that reopens it. Inside the app, `/resume` does the same.
