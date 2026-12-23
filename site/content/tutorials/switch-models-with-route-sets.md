Open `/routes` to see **Who does what**. PanCode calls a named set of model assignments a **Setup**. Try switching between a local Setup and one that uses a hosted model for chat.

::: needs
- PanCode installed, with the connections you want to use already set up. `pancode connections` lists their ids.
- Your user `settings.yaml`. `pancode paths --json` prints where it lives on this machine.
:::

::: capture tui-settings-models
:::

## Match jobs to route keys

Use `routes` for individual assignments, `routeSets` for named tables and `routes.use` for the active set. A target can be `connection[/model][:thinking]`, `main`, `off` or a list of alternatives.

::: compare
| Key | What uses it | When left unset |
| --- | --- | --- |
| `main` | The conversation with Panos | Computed default plan |
| `side` | Side roles: `memory`, `compaction`, `judge`, `triage`, `title`, `vision`, `comms` | `compaction` and `judge` fall back to `main`; others stop |
| `memory`, `compaction`, `judge`, `triage`, `title`, `vision`, `comms` | That individual side role | Inherits `side`, then its fallback rule |
| `decide`, `embed` | System One decision models (`consult`) and semantic embeddings | Unrouted; neither inherits `side` |
| `agents` | Any dispatched agent without a narrower entry | Computed default plan |
| `agents.fast`, `agents.balanced`, `agents.deep` | Agents matching that latency class | Inherits `agents` |
| `<agent-id>` | One agent, such as `reviewer`, `coder`, or a custom recipe | Inherits `agents.<want>`, then `agents` |
:::

An agent entry can also use the map form `{ to, host, order }`. `host` names one or more fleet hosts, and `order: measured` lets recorded run history reorder the target list.

Run `pancode routes --why <agent>` to check why PanCode chose one model over another. It considers load, quota and remaining budget when it ranks worker alternatives.

## Define two setups

Replace the example IDs with the ones from `pancode connections`. Use `/model` to check the model names. Add the two sets under a single `routeSets` key in your user file:

```yaml title=settings.yaml
routeSets:
  local:
    main: local-gpu/qwen3-coder
    agents: local-gpu/qwen3-coder
    agents.fast: local-small/qwen3-4b
    side: local-small/qwen3-4b
  hybrid:
    main: copilot/claude-opus-5.5:medium
    agents: local-gpu/qwen3-coder
    side: local-small/qwen3-4b
```

Here `hybrid` changes where your chat goes. It keeps workers and side jobs on your own servers. An unknown connection stops startup, so check the spelling before you restart.

## Choose a route set

You can pick a route set permanently, for one session, or for one command.

::: steps
### Make one the default

Set `routes.use` in `settings.yaml`, or run `pancode routes use hybrid`. Every new session starts on it. Add `--scope local` to save it in `.pancode/settings.local.yaml` for this project only.

```yaml title=settings.yaml
routes:
  use: hybrid
```

### Switch during a session

Type `/routes use local` in the conversation. Open `/routes` to check the result. A job pinned in the session can still override the Setup. If none of the jobs uses it, the header says `custom`.

::: capture panterm-routes
:::

### Override one launch or run

`--routes` activates a route set for one session or headless run, and `--route` overrides a single role on top of it.

```sh
pancode --routes local
pancode run --routes hybrid "Explain how this project runs its tests. Do not change files."
pancode run --agent reviewer --route reviewer=codex/gpt-6-sol:high "Review the last commit."
```

An unknown route set stops before the session starts and lists the defined sets.
:::

From a shell, `pancode routes` prints saved assignments. `pancode routes --why memory` traces the choice for memory. `pancode routes plan` previews the defaults.

## Change one role

In `/routes`, press **Tab** for **This session**, **This folder** or **Everywhere**. Choose a job and a model, tick the jobs to change with **Space**, then press **Enter**. In `/model`, press `s` to start with **Main chat** selected.

Use `pancode routes set` and `pancode routes clear` from a shell, edit `settings.yaml`, or ask Panos to change `routes.<key>` through `configure_pancode` after your confirmation.

```sh
pancode routes set compaction local-small/qwen3-4b
pancode routes set agents --host build-box --scope local
pancode routes clear compaction
```

::: prompt Change one role
Set `routes.compaction` to `local-small/qwen3-4b` for this project.
:::

To change workers across sessions Panos started, ask for the `team` scope. Child sessions take the change on their next turn unless they have their own override. Your main chat stays on its current model.
