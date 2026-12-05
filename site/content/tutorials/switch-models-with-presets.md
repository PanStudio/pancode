A preset is a named template that says which model each part of PanCode uses: the conversation, the workers, memory, compaction, the safety judge and the rest. Keep one preset for each way you work, such as a subscription, your own servers, or a mix of both, and switch between them with one command.

::: note Version scope
Written for PanCode 0.9.8. A preset chooses models; it does not test them. Whether a model handles a role well is yours to check on your own work.
:::

::: needs
- PanCode installed, with the connections you want to use already set up. `pancode connections` lists their ids.
- Your user `settings.yaml`. `pancode paths --json` prints where it lives on this machine.
:::

## What a preset holds

Presets live under `presets` in `settings.yaml`. Each key under `presets` names one preset, and `presets.use` names the one that is active. A preset maps role slots to routes. A route is `connection/model`, with an optional `:thinking` level such as `:high`. Leave out the model and the slot takes the connection's default model.

```yaml title=settings.yaml
presets:
  use: copilot
  copilot:
    chat: copilot/claude-opus-5.5:medium
    workers: copilot/claude-sonnet-5.5
    harness: copilot/claude-haiku-5.5
```

That is the whole idea. PanCode ships no named preset of its own. When guided setup maps the roles of a subscription for you, it writes one preset named after that connection and makes it active.

There are ten slots. Each one feeds a part of PanCode, and a slot you leave out keeps the route that part would use without a preset.

::: compare
| Slot | What uses it | When the preset leaves it unset |
| --- | --- | --- |
| `chat` | The conversation with Panos | `chat.connection` and `chat.model` |
| `workers` | Dispatched agents that have no other slot | `fleet.default`, then the best available connection |
| `architect` | The architect agent | The same route as `workers` |
| `critical` | The oracle and debugger agents | The same route as `workers` |
| `harness` | Scout, provenance, researcher, world-knowledge, context-bootstrap and wiki-repair | The same route as `workers` |
| `memory` | The memory side model | `context.memory`, then the chat route |
| `compaction` | Summaries when the context is compacted | `context.compaction.model`, then the chat route |
| `judge` | The safety judge | `safety.judge`, then the chat route |
| `triage` | Triage of messages you send while a turn runs | `chat.steering.triage`, then the chat route |
| `vision` | The vision tool | No vision model; the tool says the preset sets none |
:::

The verifier, tester, reviewer, coder, documenter, wiki-writer and git-master agents use the `workers` slot, and so does any agent recipe you add yourself.

## Four presets to start from

The examples below use generic connection ids. Replace them with the ids `pancode connections` lists, and with models your connection offers.

A preset can only name connections defined in the same settings. A slot on an unknown connection is a settings error: PanCode names the file and line and does not start until you fix it. `use` cannot name a preset, since it names the active one.

::: steps
### An Anthropic subscription

One Claude subscription for everything. The conversation and the critical agents take the strongest model, routine workers a mid-size model, and the fast agents and side tasks a small one.

```yaml title=settings.yaml
presets:
  anthropic:
    chat: claude/claude-opus-5-5:high
    critical: claude/claude-opus-5-5:high
    workers: claude/claude-sonnet-5-5
    harness: claude/claude-haiku-5-5
    memory: claude/claude-haiku-5-5
    compaction: claude/claude-haiku-5-5
```

### GitHub Copilot

The same shape on a Copilot seat. Copilot spells its model ids with a dot, so check the list your seat offers with `/model`.

```yaml title=settings.yaml
presets:
  copilot:
    chat: copilot/claude-opus-5.5:medium
    critical: copilot/claude-opus-5.5:high
    workers: copilot/claude-sonnet-5.5
    harness: copilot/claude-haiku-5.5
    memory: copilot/claude-haiku-5.5
```

### Local models on your own servers

Two model servers you run yourself, here with the ids `local-gpu` and `local-small`. The larger server takes the conversation and the agents that edit code; the smaller one takes the side tasks so they never wait behind a long worker call.

```yaml title=settings.yaml
presets:
  local:
    chat: local-gpu/qwen3-coder
    workers: local-gpu/qwen3-coder
    harness: local-small/qwen3-4b
    memory: local-small/qwen3-4b
    compaction: local-small/qwen3-4b
    triage: local-small/qwen3-4b
```

### A hybrid

Each slot goes where it fits: the conversation on Copilot, the architect on the Anthropic subscription, the critical agents on Codex, fast agents and memory on your own server, and the safety judge through an OpenAI-compatible API such as OpenRouter. A model id may contain a slash; everything after the first slash is the model.

```yaml title=settings.yaml
presets:
  hybrid:
    chat: copilot/claude-opus-5.5:medium
    architect: claude/claude-opus-5-5:high
    critical: codex/gpt-6-sol:high
    workers: copilot/claude-sonnet-5.5
    harness: local-gpu/qwen3-coder
    memory: local-gpu/qwen3-coder
    judge: openrouter/deepseek/deepseek-chat
    agents:
      reviewer: critical
```
:::

## Choose a preset

You choose the active preset in three places, and each one lasts as long as you say.

::: steps
### Make one the default

Set `presets.use` to the preset's name. Every new session starts on it.

```yaml title=settings.yaml
presets:
  use: hybrid
```

### Switch during a session

`/preset` lists the presets in your settings and marks the active one. `/preset local` moves this session to `local`: chat, memory and the worker default change at once, and every agent dispatched afterwards takes its slot from the new preset. The switch lasts for this session only, and works the same in an editor connected over ACP.

```text
/preset
/preset local
```

To keep the choice, open `/settings`, find **Active preset** under **Models**, and save it there.

### Start on a preset

`--preset` starts one session or one headless run on a preset without changing your settings.

```sh
pancode --preset local
pancode run --preset anthropic "Explain how this project runs its tests. Do not change files."
```

A name your settings do not define stops before the session starts, and the error lists the names that are defined.
:::

`/model` still works while a preset is active. It changes the conversation for this session. If you save that change, PanCode writes it into the active preset's `chat` slot, adding the slot when the preset had none, instead of `chat.model`. The `--connection` and `--model` flags apply on top of the preset's chat route.

::: result What you should see
`/preset` answers with the defined names and `(active)` beside the current one, and a switch answers `active this session: preset local`. `pancode doctor` lists, for each connection, the active preset's slots routed to it. This shows where each role is routed; it does not show that the model does the role well.
:::

## Change one slot

Edit `settings.yaml` directly, or ask Panos. Panos changes one slot at a time through `presets.<name>.<slot>` and shows you the change before it applies; an empty value removes the slot.

::: prompt Change one slot
Set the compaction slot of my local preset to local-small/qwen3-4b.
:::

## Pin one agent to another slot

`agents:` inside a preset moves an agent to a different slot without touching the rest. In the hybrid preset above, the reviewer runs on the `critical` route instead of `workers`. The value must be one of the ten slots, and a pin can name an agent recipe you added yourself.

Pins belong to the preset, so switching presets can move an agent too. For one run, `pancode run --agent reviewer --slot critical "Review the last commit."` picks the slot without editing settings. A slot named this way that the active preset leaves unset is refused rather than routed somewhere else.

::: limits Know what a preset does not do
- A preset chooses models, not machines. Where a worker runs is set by your fleet hosts.
- PanCode checks presets whenever it reads settings. An unknown slot, a slot on an unknown connection, or a pin to something that is not a slot stops startup with the line to fix; `pancode doctor` lists them all. Removing a connection removes the slots that name it.
- A subscription route keeps its provider's authentication and usage terms, and some bridges are text-only, so check a route before you put it in the `vision` slot.
- Nothing here measures quality or cost. Compare models on your own tasks before you settle on a preset.
:::

::: next
- [Choose a model for your project](/tutorials/choose-model-for-your-project.html)
- [Run PanCode on a local model](/tutorials/run-on-a-local-model.html)
- [Connection guide](/docs/guide/configuration-and-connections.html)
- [How the drivers work](/research/drivers.html)
:::
