# Show me around

Ask PanCode to walk you through itself, one stop at a time.

## Ask in your own words

Your first interactive launch shows a once-only skippable tour (four core steps, plus a side-rail step when the rail is shown and a tabs step when window tab control is active, or a one-line notice in screen-reader and ASCII mode; replay with `/tour`). Its last step offers to ask Panos `Show me around PanCode`, or type it yourself in any session:

```text
Show me around PanCode
```

"Give me a tour", "what can you do" and "help me set this up" work the same way. PanCode's guides and source ship with every install, and PanCode reads its own live settings, so it looks up each detail before it tells you.

## What happens

1. PanCode checks the session's model, autonomy level and whether the project has a handbook.
2. It asks one question: a quick overview, one topic, or help with setup. Your answer sets the length.
3. It shows one stop at a time, names the command that reaches it, and offers to do it now.
4. It changes nothing without your yes. Setting a model, changing a setting, indexing the project and installing a pack each wait for your answer.
5. It stops when you have enough and names one thing to try next.

## Stops

| Stop | What you see | Guide |
| --- | --- | --- |
| The screen | The composer, the status line, `?` for the key card, `/` for commands | [Commands and shortcuts](/docs/guide/commands-and-modes.html) |
| Working | Plain requests, `@` to attach a file, `!` for a shell command, `/rewind`, `/views` | [Tools and permissions](/docs/guide/tool-usage.html) |
| Models and settings | `/model`, `/settings`, output detail, thinking effort | [Connect a model](/docs/guide/configuration-and-connections.html) |
| Context and sessions | `/context`, `/compact`, `/resume`, `/tree`, `/memory` | [Save and resume work](/docs/guide/context-continuity.html) |
| Workers | `/run`, `/fleet`, `/tasks`, `/loop` | [Workers and fleets](/docs/guide/fleet-dispatch.html) |
| Safety | Autonomy levels, approval cards, the sandbox | [Sandbox and safety](/docs/guide/sandbox-and-safety.html) |
| Packs | Skills, agents and plugins from PanHub | [Packs from PanHub](/docs/guide/panhub.html) |
| When something is wrong | `/doctor`, `/usage` | [Check your installation](/docs/guide/doctor.html) |

A word you do not know is in the [Glossary](/docs/guide/glossary.html).
