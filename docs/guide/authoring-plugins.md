# Authoring a portable agent plugin

An agent plugin packages a workflow and its supporting resources as one versioned installation: skills, prompt templates, agents, playbooks and the files they read. You write a root `plugin.json`, add your resources, validate the package, and install it from a path or a hub index. A plugin is content only: installation and discovery do not execute plugin code, and code that changes PanCode itself ships as a separate [extension](harness-extensions.md). Scripts in a plugin become ordinary executables only when a user or tool explicitly runs them, under normal safety policy.

Its canonical identity is the [Agent Plugins 1.0.0 manifest](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json). PanCode keeps the complete package together, verifies its full-tree digest, and discovers the resources supported by the current runtime. This page owns the manifest fields, and `isPluginId` in [plugin-id.ts](../../src/core/plugin-id.ts) validates package identifiers. Package invariants are in the [hub architecture](../architecture/panhub.md) and operator commands are in [the hub guide](panhub.md).

The minimal package has a root `plugin.json` and an immediate child skill directory:

```text
lab-research/
  plugin.json
  skills/
    research/
      SKILL.md
```

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "lab-research",
  "version": "1.0.0",
  "description": "Research from supplied lab evidence"
}
```

## Root manifest fields

The root schema permits exactly these keys, and any other key is a validation error.

| Key | Rule |
| --- | --- |
| `$schema` | Required. Must equal `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`. |
| `name` | Required. 1 to 64 lowercase letters, digits, hyphens or periods, beginning and ending with an alphanumeric character, with neither `--` nor `..`. `state.json` is reserved as installation bookkeeping. |
| `version` | Required, including for a local authoring install. An explicit Semantic Version of at most 256 characters, with no `v` prefix. Numeric prerelease identifiers cannot contain leading zeros. |
| `description`, `homepage`, `repository`, `license` | Optional strings. |
| `author` | Optional object with string `name`, `email` and `url`. |
| `keywords` | Optional array of strings. |
| `extensions` | Optional map of namespaced objects. PanCode reads only its own namespace, `dev.pancode`. |

A root `state.json` is rejected, and `plugin.json` must be a regular file at the package root. A root `mcp.json` is preserved and reported as a warning. Its servers become plugin-scope declarations after installation and enablement; none launches until the operator runs `pancode mcp trust <id>`, except that a first-party `core` pack installed from the index PanCode ships is trusted while its files match the pinned digest. See [plugin MCP loading](plugins.md#how-plugin-resources-reach-a-session).

### Per-tool action classes in mcp.json

`mcp.json` has the Agent Plugins shape `{"mcpServers": {"<id>": {...}}}`. A server entry accepts `type` (`stdio`, the default, or `http`), `command`, `args`, `cwd`, `env`, `timeoutMs`, `network`, `allow`, `fileTargets` and PanCode's `toolActionClasses`, `toolPathArguments` and `envVars`; an `http` entry names `url` and optional `headers` in place of `command`, `args`, `cwd` and `env`, and `envVars` needs a stdio server. Any other field fails the whole file closed. `network` and `allow` in a plugin file are ignored with a warning, because only the operator grants network or egress with `pancode mcp trust <id> --network` or `--allow <host:port>`, and `fileTargets` is ignored because only the operator's user `mcp.yaml` lists a server's file targets. `${PLUGIN_ROOT}` (the installed plugin root), `${PLUGIN_DATA}` (a writable directory under PanCode's data root, created before launch, kept across updates and removed when the plugin is removed) and `${WORKSPACE_ROOT}` (the project root of the session that loads the server) expand in `args`, `env` values and `cwd`, never in `command`, and the server process gets all three as environment variables; an `env` entry of any of those names fails the file. A `cwd` is relative to the plugin root, or starts with one of the three variables and stays inside that directory. The declaration digest covers the text as written, so it does not depend on where the plugin is installed or which project opened it. `command` is an executable name or an absolute path, so launch a bundled file as `"command": "node", "args": ["${PLUGIN_ROOT}/server.mjs"]`; PanCode puts the directory of the Node it runs on first on a plugin server's `PATH`, so `node` is that Node even on a host without one; a user or project server gets the same directory last, so its own `node` and `npx` win. `toolActionClasses` maps up to 128 tool names to `read`, `execute`, `destructive` or `unknown`, so a pack can let its read tools run while its file-writing tools ask:

```json
{
  "mcpServers": {
    "pandas": {
      "type": "stdio",
      "command": "pandas-mcp",
      "args": ["--stdio"],
      "timeoutMs": 120000,
      "toolActionClasses": {
        "statistical_summary": "read",
        "save_data": "destructive"
      }
    }
  }
}
```

`pancode mcp list` and `pancode mcp trust` print the map, and the declaration digest that the trust record pins covers it, so editing a class in an installed package makes the server's trust stale. The map applies only once the server is trusted. A listed tool takes its declared class; a tool the map does not list takes the class in the trust record, which stays `unknown` (asks) unless the operator passes `--action-class` to `mcp trust`. The bundled `literature` pack classifies every tool it ships this way; see [Science packs](panhub.md#science-packs). Source: `src/domains/mcp/config.ts`, `src/domains/mcp/action-classes.ts`.

A plugin server's environment is PanCode's fixed safe set plus its `env`. `envVars` lists, at most 32, the variables it also takes from PanCode's own environment at launch: a name such as `MODULEPATH`, or a prefix of at least 4 characters ending in `*` such as `LMOD_*`. `PANCODE_*`, `NODE_OPTIONS`, `BASH_ENV`, `ENV`, `LD_PRELOAD`, `LD_AUDIT` and names that look like secrets are refused. The names are in the declaration digest and `pancode mcp list` prints them; their values never are. The bundled `hpc` pack passes the module and Spack variables this way.

A skill in the package can confine itself to those server tools: its `allowed-tools` may name a full MCP capability (`mcp_<id>__<tool>`) or extension capability (`extension_<id>__<tool>`), which is kept as written. See the skill frontmatter fields in [extensions-and-sharing.md](extensions-and-sharing.md).

## The PanCode namespace

`extensions["dev.pancode"]`, called the PanCode namespace, holds optional product metadata inside the portable manifest. A plugin containing `skills/<name>/SKILL.md` needs only the root identity fields above: PanCode discovers the conventional `skills/` directory. A standalone skill package with a root `SKILL.md` declares `kind: "skill"`, `resources.skills: "."` and its one public skill component through the extension; the supplied skill template demonstrates that form, and `pancode hub package <directory>` generates it for an existing bare skill while preserving its scripts and references. PanCode prompts, strict agents, playbooks and explicit component graphs also use this metadata. The key does not select a directory: its `resources` map names the paths the package actually uses.

| Field | Rule |
| --- | --- |
| `manifestVersion` | Must be `1` whenever the object is present. |
| `kind` | `plugin` (default) or `skill`. |
| `requires` | Package dependencies as `kind:name` references (see [Package dependencies](#package-dependencies)). |
| `skillTriggers` | Trigger phrases this package adds to skills of the packages it requires (see [Added skill triggers](#added-skill-triggers)). |
| `compatibility.pancode` | Optional SemVer range. Install and load refuse a package whose range excludes the running PanCode. |
| `project` | Plugin only: `{path, sha256, pancode?}` naming one top-level folder of the package, such as a course kit or a starter project, that [`pancode hub new`](panhub.md#start-a-project-from-a-plugin) copies into a new project. The folder may not hold a resource directory. The optional `pancode` names a relative folder inside it (no `..`) whose `settings.yaml` and `safety.yaml` `hub new` writes to the new project's `.pancode/`, untrusted until `/trust`; validation refuses a `pancode` folder that does not exist. `pnpm run hub:pin` writes its `sha256`, validation refuses a folder that does not match it, an install leaves the folder out, and the plugin's content digest excludes it, so pins, installs, drift and integrity checks agree. |
| `board` | Plugin only: `{views: [...]}`, one to eight board views whose command prints a `pancode.board.view/v1` document (see [Board views](#board-views)). |
| `resources` | Map from `skills`, `prompts`, `agents` or `playbooks` to a relative directory inside the package. |
| `components` | Up to 1024 component declarations (see [Components and references](#components-and-references)). |

Resources use ordinary top-level directories (`agents/`, `prompts/`, `skills/`, `playbooks/`), while `assets/` holds shared supporting files. PanCode content may instead live under a `dev.pancode/` directory, which keeps peer hosts from default-scanning it; top-level directories are recommended for new packages. Portable skills must use the root `skills` directory unless the package is a standalone skill package.

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "lab-research",
  "version": "1.0.0",
  "description": "Research from supplied lab evidence",
  "extensions": {
    "dev.pancode": {
      "manifestVersion": 1,
      "compatibility": { "pancode": ">=0.9.0" },
      "resources": {
        "skills": "skills",
        "prompts": "prompts",
        "agents": "agents"
      },
      "components": [
        {
          "kind": "resource",
          "id": "methods",
          "path": "assets/methods.md"
        },
        {
          "kind": "skill",
          "id": "research",
          "path": "skills/research/SKILL.md",
          "requires": ["resource:methods"]
        },
        {
          "kind": "agent",
          "id": "researcher",
          "path": "agents/lab-research-researcher.md",
          "requires": ["skill:research"]
        },
        {
          "kind": "prompt",
          "id": "start",
          "path": "prompts/lab-research/start.md",
          "requires": ["agent:researcher"]
        }
      ]
    }
  }
}
```

Create every declared directory and file before validation. A manifest declaring any other resource kind, `themes` included, fails validation.

### Package kinds

A `plugin` may carry many public components. A `skill` package is a single-component package, and the manifest parser and `hub validate` enforce these rules:

- It declares exactly one public `skill` component.
- Its `resources` map holds only its `skills` root.
- The resource root exposes exactly the declared `SKILL.md`. Private supporting files may sit elsewhere in the package.
- A standalone skill package uses `resources.skills: "."` with a root `SKILL.md`.
- `README.md` stays at the package root, outside any resource directory, so the loader does not discover it as a second public component.

### Components and references

Component kinds are `skill`, `prompt`, `agent`, `playbook`, `script`, `resource`, and `tool`. A component has a stable `kind:id` identity (id: lowercase letters, digits, dots, underscores and hyphens, at most 80 characters), one contained file path, and optional `requires` references to other components in the same plugin. A skill points to its `SKILL.md`. Dependencies must exist and form an acyclic graph. Native discoverable components (`skill`, `prompt`, `agent`, `playbook`) must live beneath their declared resource root, and agent and playbook files must sit directly in that root because nested ones cannot be discovered. Component metadata records relationships; it does not execute scripts or register tool implementations.

PanCode text can refer to `${pluginRoot}/assets/methods.md` or `${component:resource:methods}`. Prompts, agent bodies, and skills recognize prose markers with portable, space-free slash suffixes. For a filename containing spaces or Unicode, declare a component and refer to its `kind:id`. The referenced target must exist within the declaring package. Playbook argument paths use a separate complete-path parser: the reference must occupy the whole argument, and containment is checked after expanding the entire suffix, including spaces and Unicode. A reference embedded in an option such as `--file=${pluginRoot}/data.csv` is rejected; pass the path as its own argument. These are PanCode reference forms; peer exports translate instructions and paths for their native host. Portable skill text should use relative file references where practical.

Prompt names follow their path beneath the prompts root, with directory separators written as colons. The example exposes `/lab-research:start`. Give agent and playbook filenames a package prefix to keep their registered identities unambiguous. Agents retain the strict version 1 contract, including required and optional tool lists, budget, and result contract. A plugin agent's audience is always `custom`: it may omit the `audience` line or write `audience: custom`, and any other value fails validation. A plugin's agents may bind skills from their own package, and a bound skill must be trusted and live inside that package. Workers have no `ask_user`; interviews belong to the orchestrator.

### Package dependencies

Package dependencies live in `extensions["dev.pancode"].requires` as typed references such as `["plugin:data-analytics"]` or `["skill:ship"]`: `plugin:` or `skill:`, a lowercase name and no version. Validation refuses an entry that is not such a reference, one that names the package itself and one listed twice, naming `requires[<i>]` and the reason. Copy the same requirements into the hub index row, because install refuses a package whose manifest and index rows disagree; `pnpm hub:pin` and `pnpm hub:check` refuse a reference the index does not hold, and the site catalog row shows it under Requires. They name packages, while component `requires` names files within one package. Neither declares an execution hook. `pancode hub install` and `hub new` install every missing requirement first, in the same scope, and record which package required it ([Install a pack](panhub.md#install-a-pack)). The dependency rules (acyclic, installed, enabled, loadable) are invariant 6 of the [hub architecture](../architecture/panhub.md).

### Added skill triggers

A package that requires another may add trigger phrases to that package's skills, so its own users' words reach them without changing the required package. The course kit `plugin:analytics-classroom` adds Greek phrases to the English skills of `plugin:data-analytics` this way:

```json
"extensions": {
  "dev.pancode": {
    "manifestVersion": 1,
    "requires": ["plugin:data-analytics"],
    "skillTriggers": {
      "plugin:data-analytics/pandas-descriptive": ["περιγραφική ανάλυση", "συγκεντρωτικός πίνακας"]
    }
  }
}
```

A key is `<plugin|skill>:<pack>/<skill>`, and its `<plugin|skill>:<pack>` part must be in the same manifest's `requires`. At most 64 keys, each with 1 to 32 phrases of 1 to 120 characters after trimming, none repeated within a key. Validation refuses anything else, naming `skillTriggers["<key>"]` and the reason, such as `plugin:other is not in requires`. `pnpm hub:check` also refuses a key whose required pack under `hub/packs/` ships no skill of that name.

The skill loader adds the phrases only while the adding package loads (enabled, the effective copy, valid, compatible and, at project scope, workspace-trusted) and is not foreign; a key naming a skill the required package did not load gives one loader warning. Added phrases feed the ranked skills reminder, the `context` tool's skill filter, `pancode hub components` and the inventory search, with the same folding of case, accents and the Greek final sigma as a skill's own `triggers`. The skill's description, its `triggers` and its catalog row never change. `pancode hub inspect` of the adding package lists `adds triggers: plugin:data-analytics/pandas-descriptive (2), ...`, `hub inspect` of the required package notes `+2 triggers from plugin:analytics-classroom` on each skill, and the TUI `/hub` member detail shows them as Added triggers. Source: `skillTriggerGrants` in [resources.ts](../../src/domains/plugins/resources.ts) and `skillTriggerPhrases` in [loader.ts](../../src/domains/hub/skills/loader.ts).

### Board views

A plugin may add views to the [board](panes-and-files.md#the-board-dock), the dock and `/view` category that show analysis results beside a session. A pack ships no interface code: each view is a command whose standard output is one [`pancode.board.view/v1`](../architecture/board-views.md) document, which PanCode validates and draws.

```json
"extensions": {
  "dev.pancode": {
    "manifestVersion": 1,
    "board": {
      "views": [
        { "id": "lab", "title": "Lab", "command": ["uv", "run", "python", "tools/check.py", "--json"], "refresh": "turn" }
      ]
    }
  }
}
```

| Field | Rule |
| --- | --- |
| `id` | Lowercase letters, digits and hyphens, starting with a letter or digit, at most 40 characters, unique in the plugin. The board names the view `plugin:<name>/<id>`. |
| `title` | Plain text of 1 to 60 characters. |
| `command` | An argv of 1 to 32 plain strings. `command[0]` is a program name looked up on `PATH` or a workspace-relative path (no absolute path, backslash or `..`). |
| `refresh` | `turn` (default) reruns the view after a turn that may have changed workspace files while the view is shown; `manual` reruns it only on the board's refresh key. |

Only a `plugin` package declares views, and validation refuses an unknown key or any other value. PanCode runs a view only for a loadable copy (valid, compatible, enabled, the effective copy and, at project scope, workspace-trusted) whose install record is not foreign, and only in a folder whose project plugins you have trusted, because the command runs that folder's files. This holds for a user-scope copy too: in a folder with no trusted plugin state, such as one you just opened, its view shows one failed `not run` row that names `/trust` and `pancode hub install plugin:<name> --project`. A copy from `hub import`, `interop adopt` or a `listed` community row is foreign, and its view shows a `not run` row as well. A project copy that waits for `/trust` keeps its views listed, each as a `not run` row, and runs nothing. The command runs from the workspace root through PanCode's safe launcher, with a 30 second limit and a 512 KiB document limit. Where the main session's own shell runs in the OS sandbox, the view command does too, with the network denied and `UV_OFFLINE=1`, so a uv project must be prepared with `pancode prepare` first; an unprepared one shows a `not prepared` row that says so. A view should read the workspace and print, never fetch. A command that does not start, runs too long, exits non-zero (the row quotes the last stderr line that names an error), prints too much or prints an invalid document becomes a view with one failed row naming the reason, never a half-drawn view. When the user opens a status or table row that carries an `open` word, the board runs the same command with that word appended to its argv, which is how a course overview opens one lab. Source: [board-views.ts](../../src/domains/plugins/board-views.ts).

## Validation

```bash
pancode hub validate ./lab-research --json
pancode hub inspect ./lab-research --json
```

`hub validate <pack-path|skill-dir|SKILL.md>` performs a read-only content and payload validation before any installation or registration. It exits 0 for a valid package and 1 otherwise, and a `SKILL.md` argument, or a bare skill directory without a `plugin.json`, validates one skill file. With `--json` it prints the candidate manifest plus `manifestValid`, `valid` and a `validation` object holding `contentValid`, per-resource `resources`, `diagnostics` (each with a `severity`, a code such as `ERR_MANIFEST`, `ERR_SKILL`, `ERR_PROMPT`, `ERR_AGENT`, `ERR_PLAYBOOK`, `ERR_COMPONENT` or `ERR_PACKAGE_REFERENCE`, and a path) and `prerequisites`.

- **Manifest validity**: parses `plugin.json` against the schema, verifying identifiers, SemVer compliance, and declared resource roots.
- **Payload and schema validation**: validates skills, prompt loadability, and agents against strict v1 schemas, policy budgets, and the custom audience rule; parses playbook DAGs, loop boundaries, and write boundaries.
- **Package reference resolution**: ensures all `${component:...}` and `${pluginRoot}` references point to existing files within the package boundary.
- **Prerequisite separation**: reports required external commands and core agents as environment prerequisites (`type` is `command` or `agent`) rather than failing package content validity.
- **Read-only**: leaves package files, repository files, and installation state roots completely unchanged.

`hub inspect <path>` prints the manifest candidate without the content checks. Installation validates the exact manifest bytes included in the tree digest, then stages and publishes the package; see [the hub guide](panhub.md#lifecycle) for the install, update, drift and removal commands, and the [hub architecture](../architecture/panhub.md) for the integrity and state rules.

## Host projections and runtime capabilities

Agent Plugins 1.0.0 standardizes skills and MCP declarations. PanCode consumes portable skills, its own namespace and explicitly trusted server declarations in a root `mcp.json`. Disabling, removing or changing the installed plugin withdraws those declarations; see [plugin MCP loading](plugins.md#how-plugin-resources-reach-a-session). Claude Code and Gemini have their own native manifests and component formats. A package exporter must translate those formats and report which features are native, adapted as instructions, or unavailable. An exported skill workflow does not establish that a peer host runs PanCode playbooks.

Two layouts need no exporter at all, because Claude Code and Codex load them directly from the unchanged package:

- A standalone skill package with a root `SKILL.md`, no `skills/` directory and no top-level `skills` manifest field. Claude Code loads it as a single-skill plugin and takes the invocation name from the `SKILL.md` frontmatter. Codex finds the same directory under any of its skills roots.
- A plugin with a real `skills/` directory. Both hosts publish exactly those skills.

What a peer host does *not* load matters just as much. Claude Code scans a plugin root for `agents/`, `commands/`, `hooks/`, `output-styles/` and `.mcp.json` with no manifest asking it to. A PanCode strict-v1 agent sitting in a top-level `agents/` directory is therefore picked up and shown as a native Claude agent, tools, model and budget fields included, none of which that host honors. PanCode `prompts/` and `playbooks/` are inert to it. A first-party plugin with a root `mcp.json` gets a root `.mcp.json` that `pnpm run hub:pin` generates from it, with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` renamed to `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}`, `${WORKSPACE_ROOT}` written as `.` (Claude Code starts a plugin server in the workspace), and PanCode's policy fields dropped, so the marketplace publishes its server beside its skills.

That leaves a real choice when a package should serve both audiences. Ordinary top-level `agents/` and `prompts/` directories are the recommended PanCode layout and stay a valid first-class hub pack; the repository marketplace simply does not publish such a package, and `pnpm run hub:pin` prints the reason. To publish it as well, declare its PanCode resource roots at paths no peer host scans, for example `"agents": "native/agents"` in the manifest's `resources` map, and put the agents there.

Keep the skill layout intact when you edit a package: adding a `skills/` directory to a standalone skill silently stops its root `SKILL.md` from loading. [hub-portability.test.ts](https://github.com/PanStudio/pancode/blob/main/tests/extended/hub-portability.test.ts) asserts all of this for every curated package. See [coding agent interoperability](interop.md) for the exact install commands.

Extensions are a separate package kind with their own manifest, installation state and consent; see [Extensions](harness-extensions.md), and write one against the [extension API](sdk.md). They cannot declare domain resources: prompts, agents, skills, playbooks and reference files ship in a plugin. An extension that serves a plugin names it with `plugin: <name>` in its own manifest, and the plugin's prompts keep a working fallback for when the extension is absent.

## Authoring templates and contributor journey

PanCode provides working, valid authoring templates for the two content kinds in `hub/_authoring/templates/`:

- `hub/_authoring/templates/skill/`: Standalone skill with house conventions and triggers.
- `hub/_authoring/templates/plugin/`: Plugin showing an agent binding a contained skill, prompts, and supporting assets.

Templates are reference models: `pnpm run hub:pin` validates them and leaves them out of `hub/index.yaml`. Follow this unified contributor journey:

1. **Choose package kind**: Decide whether your package is a standalone `skill` exposing exactly one public skill, or a composite `plugin` combining multiple components such as skills, agents, prompts and playbooks. Code that changes PanCode is an extension, authored with `pancode extensions init` and the [extension API](sdk.md) instead.
2. **Copy authoring template**: Copy from `hub/_authoring/templates/<kind>/` into your project or repository.
3. **Author resources**: A standalone skill package exposes exactly one public `SKILL.md` in its declared resource directory. Packages may carry explicitly invoked scripts (for example for offline evaluation or verification tasks); these are declared metadata and are strictly distinct from extensions, which run code with hooks and runtime tools.
4. **Validate**: Run `pancode hub validate ./lab-research --json` to verify manifest schemas, resource payloads, reference syntax, and loadability.
5. **Pin and check**: Maintainers run `pnpm run hub:pin` and `pnpm run hub:check` to refresh and verify full-tree distribution pins, which also refreshes the normalized skill evidence. The registry files and pin stages are described in [the hub guide](panhub.md#registry-and-pins).
6. **Try in an isolated project**: Register locally with `pancode hub register ./lab-research --project`. Registration writes identity, version, source, and full-tree SHA-256 into the scoped `hub.yaml` without installing. Preview and install with `hub install plugin:lab-research --project --dry-run`, then `hub install plugin:lab-research --project`. An operator install into new or already trusted project state can approve the identities it wrote. Identical reinstalls, disables and removals preserve consent; an unapproved identity needs `pancode config trust plugins`. See [project package trust](panhub.md#workspace-trust-for-project-packages). Test invocation through `/skill <name>`, `/run`, prompt slash commands, or `/fleet run <playbook>`.
7. **Submit it to PanHub**: For a first-party pack, push your topic branch to your fork and submit a PR against the current development version branch. A pack that lives in its own repository is submitted as one row file; see [Community packs](panhub.md#community-packs).
