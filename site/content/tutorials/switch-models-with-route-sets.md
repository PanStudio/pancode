Name a table of model routes in `settings.yaml`. Keep one route set for a subscription and another for your own servers, then switch the whole set instead of editing each role one by one.

::: needs
- PanCode installed, with the connections you want to use already set up. `pancode connections` lists their ids.
- Your user `settings.yaml`. `pancode paths --json` prints where it lives on this machine.
:::

## What a route table holds

Model routing uses one table shape across every scope: `routes` sets the active assignments, `routeSets` holds named tables, and `routes.use` activates one set. Each target is `connection[/model][:thinking]`, `main`, `off`, or a fallback list.

```yaml title=settings.yaml
routes:
  use: copilot
routeSets:
  copilot:
    description: "GitHub Copilot seat across main, workers, and side roles"
    main: copilot/claude-opus-5.5:medium
    agents: copilot/claude-sonnet-5.5
    agents.fast: copilot/claude-haiku-5.5
    side: copilot/claude-haiku-5.5
```

PanCode resolves a role narrowest scope first: `call`, `session`, `team`, `thread`, `project.local`, `project`, `user`, then `default`. Inside a scope, an explicit key overrides `routes.use`, and a specific role beats its group (`side`, `agents.<want>`, or `agents`).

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

When a worker route lists multiple targets, PanCode also orders alternatives using live endpoint load, fresh credential-matched quota warnings or denials, and known cost headroom, backed by deterministic cross-process capacity reservations. Run `pancode routes --why <agent>` to inspect the `Live` reasons behind the chosen order.

When a side role names a model its server has not loaded, PanCode skips the unusable target and continues down its fallback list instead of blocking the main turn.

## Four route sets to start from

The examples below use generic connection ids. Replace them with the ids `pancode connections` lists, and with models your connection offers.

A route table can only name defined connections and known agents. An unknown connection or agent stops startup with the exact key path to fix.

::: steps
### An Anthropic subscription

One Claude subscription for everything. The main conversation and deep agents take the strongest model, balanced workers a mid-size model, and fast agents and side roles a small one.

```yaml title=settings.yaml
routeSets:
  anthropic:
    main: claude/claude-opus-5-5:high
    agents.deep: claude/claude-opus-5-5:high
    agents: claude/claude-sonnet-5-5
    agents.fast: claude/claude-haiku-5-5
    side: claude/claude-haiku-5-5
```

### GitHub Copilot

The same shape on a Copilot seat. Copilot spells its model ids with a dot, so check the list your seat offers with `/model`.

```yaml title=settings.yaml
routeSets:
  copilot:
    main: copilot/claude-opus-5.5:medium
    agents.deep: copilot/claude-opus-5.5:high
    agents: copilot/claude-sonnet-5.5
    agents.fast: copilot/claude-haiku-5.5
    side: copilot/claude-haiku-5.5
```

### Local models on your own servers

Two model servers you run yourself, here `local-gpu` and `local-small`. The larger server takes the conversation and editing workers; the smaller server takes fast agents and side roles so they never wait behind a long edit.

```yaml title=settings.yaml
routeSets:
  local:
    main: local-gpu/qwen3-coder
    agents: local-gpu/qwen3-coder
    agents.fast: local-small/qwen3-4b
    side: local-small/qwen3-4b
```

### A hybrid

Send each role where it fits: conversation on Copilot, deep agents on Codex, fast agents and memory on your own server, the safety judge on OpenRouter, and `reviewer` pinned to a stronger route. Everything after the first slash is the model id.

```yaml title=settings.yaml
routeSets:
  hybrid:
    main: copilot/claude-opus-5.5:medium
    agents.deep: codex/gpt-6-sol:high
    agents: copilot/claude-sonnet-5.5
    agents.fast: local-gpu/qwen3-coder
    side: local-gpu/qwen3-coder
    judge: openrouter/deepseek/deepseek-chat
    reviewer: codex/gpt-6-sol:high
```
:::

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

`/routes` opens the routes table, showing each role's resolved target, scope, and fallbacks. Press `u` to preview each named `routeSets` entry with its optional `description` and resolved key model assignments before applying it.

When an active session override already shadows keys in the previewed set, the picker flags the shadowed keys before you switch. `/routes use local` switches this session directly, including over ACP.

```text
/routes
/routes use local
```

::: capture panterm-routes
:::

### Override one launch or run

`--routes` activates a route set for one session or headless run, and `--route` overrides a single role on top of it.

```sh
pancode --routes local
pancode run --routes anthropic "Explain how this project runs its tests. Do not change files."
pancode run --agent reviewer --route reviewer=codex/gpt-6-sol:high "Review the last commit."
```

An unknown route set stops before the session starts and lists the defined sets.
:::

`/model` still works at any time. Its picker lets you apply the choice to this session, the current thread, this project, or your user defaults, writing `routes.main` in the chosen scope.

::: result What you should see
`/routes use local` answers `active this session: route set local`. From a shell, `pancode routes` prints the full resolved table, `pancode routes --why memory` traces every scope it checked for `memory`, and `pancode routes plan` previews computed defaults for your connections.
:::

## Change one role

Use `pancode routes set` and `pancode routes clear` from a shell, edit `settings.yaml`, or ask Panos to change `routes.<key>` through `configure_pancode` after your confirmation.

```sh
pancode routes set compaction local-small/qwen3-4b
pancode routes set agents --host build-box --scope local
pancode routes clear compaction
```

::: prompt Change one role
Set `routes.compaction` to `local-small/qwen3-4b` for this project.
:::

::: limits Know what route sets do not do
- A route table chooses models and optional fleet hosts; it does not create connections or install SSH hosts.
- PanCode validates routes whenever it reads settings. An unknown connection, unknown agent, or unknown set stops startup with the exact key path; removing a connection clears its route references.
- A subscription route keeps its provider's authentication and usage terms, and some bridges are text-only, so check a route before using it for `vision`.
- Nothing here measures quality or cost. Compare models on your own tasks before settling on a route set.
:::

::: next
- [Choose a model for your project](/tutorials/choose-model-for-your-project.html)
- [Run PanCode on a local model](/tutorials/run-on-a-local-model.html)
- [Connection guide](/docs/guide/configuration-and-connections.html)
- [How the drivers work](/research/drivers.html)
:::
