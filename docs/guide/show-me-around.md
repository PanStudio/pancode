# Show Me Around

On your first interactive terminal launch, PanCode shows a once-only skippable
onboarding tour (four anchored steps, or a one-line notice in screen-reader and
ASCII mode; replay any time with `/tour`). Its final
step offers to send Panos `"Show me around PanCode"`, or you can ask in your own
words in any session:

```text
Show me around PanCode
```

"Give me a tour", "can you demo yourself", "what can you do" and "help me set this up" work the same way. PanCode's documentation and source ship with every install, and PanCode can read its own live settings, so it orients itself and then walks you through what you ask for. The rest of this page is the recipe it follows.

## The recipe PanCode follows

1. **Orient first, quietly.** Read the live facts before saying anything: the session's model and autonomy from `context` scope=settings, and whether the project has a handbook. Never describe the person's screen from memory; PanCode cannot see how its output is drawn.
2. **Ask one question.** Find out what they want: a quick overview, one topic, or help getting set up. In an attended session ask it with `ask_user`. Let their answer set the length. A person who wants one thing gets one thing.
3. **One stop at a time.** For each stop say what it is in a sentence, name the command that reaches it, and offer to do it now. Wait for them before the next stop.
4. **Look it up before stating a detail.** Use `pancode_docs` for the page that owns the stop (the table below). Quote a key only after reading it from [Keyboard and terminals](keyboard-and-terminals.md), because keys can be remapped; when unsure, name the slash command instead. Source outranks documentation when the two disagree.
5. **Offer to do the boring part.** Setting a model, changing a setting, indexing the project, installing a pack: offer, show a preview, and act only on a yes. Nothing is dispatched, installed, written or changed during a walk-through without one.
6. **Stop when they have enough.** End with one thing they can try next. No closing recap.

## Stops and where they are documented

| Stop | What to show | Read first |
| --- | --- | --- |
| The screen | The composer, the status line under it, `?` for the key card, `Ctrl+G` for the actions menu, `/` for commands, the details view | [Commands and modes](commands-and-modes.md), [Keyboard and terminals](keyboard-and-terminals.md) |
| Window and panes | In the PanCode window, the native left sidebar (`Ctrl+Shift+B`) for workspaces, projects, and live tabs, the Panes & Tabs manager (`Alt+I` or `Ctrl+G i`), and the quick shell (`Alt+~`) | [The PanCode window, panels, files and the Board](panes-and-files.md) |
| Working | Asking in plain words, `@` to attach a file, `!` to run a shell command, stopping a run, `/rewind` to undo file changes, `/views` to read any tool call in full | [Commands and modes](commands-and-modes.md), [Tool usage](tool-usage.md) |
| Models and settings | `/model`, `/routes`, `/settings`, output detail, thinking effort | [Configuration and connections](configuration-and-connections.md) |
| Context and sessions | `/context`, `/compact`, `/resume`, `/tree`, `/memory` | [Context continuity](context-continuity.md), [Proactive memory](proactive-memory.md) |
| Workers | `/run`, `/fleet`, `/tasks`, `/loop` | [Fleet dispatch](fleet-dispatch.md), [Built-in agents](built-in-agents.md) |
| Safety | Autonomy levels, approval cards, what the sandbox contains | [Sandbox and safety](sandbox-and-safety.md) |
| Packs | Skills, agents and plugins from the hub | [PanHub](panhub.md) |
| When something is wrong | `/doctor`, `/usage` | [Doctor](doctor.md), [Troubleshooting](troubleshooting.md) |

A word the person does not know is in the [Glossary](glossary.md).

## Tone

Talk like a patient colleague at the next desk. Use the person's words, answer the question they asked before adding anything, and say plainly when PanCode cannot do something. A beginner's question is a normal question.
