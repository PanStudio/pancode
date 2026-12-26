# The hub

The hub is PanCode's catalog of installable packages: one index, a review process for external entries, and the bundled packages under `hub/packs/`.

The commands are `runHubCommand` in [hub.ts](../../src/cli/hub.ts). Discovery and install plans are `discoverHub` and `planHubInstall` in [hub.ts](../../src/domains/hub/hub.ts), lifecycle plans are `planHubAction` in [hub-actions.ts](../../src/domains/hub/hub-actions.ts), signed remote index verification is `refreshRemoteIndex` in [hub-trust.ts](../../src/domains/hub/hub-trust.ts), and the terminal browser is `openHubOverlay` in [hub.ts](../../src/interactive/overlays/hub.ts). Package invariants and marketplace trust are in the [hub architecture](../architecture/panhub.md); manifest fields are in [authoring-plugins.md](authoring-plugins.md).

## What the hub is

PanHub distributes three installable package kinds: `skill`, `plugin`, and `extension`.

- A `skill` packages one reusable procedure (`SKILL.md`) with a root `plugin.json`, Semantic Version, and full-tree SHA-256 pin.
- A `plugin` is an Agent Plugin (`plugin.json`) bundling related content: skills, agents, prompts, playbooks, scripts, and MCP server declarations. Skills and plugins share one installation state and never run code during installation or discovery.
- An `extension` adds executable PanCode behavior in its own process (`pancode-extension.yaml`), with its own installation state and capability-envelope consent. A plugin and an extension are always separate packages.

Every official catalog row carries two editorial classifications alongside its review tier:

- **Browse domain (`category`):** one of six primary work areas across all three kinds: `developer-tools` (Developer tools), `planning-and-teamwork` (Planning, teamwork and learning), `science-and-data` (Science and data), `documents-and-knowledge` (Documents and knowledge), `papers-and-writing` (Papers, citations and writing), and `communications` (Communications).
- **Lineage (`lineage`):** editorial authorship carried on official catalog offers, independent of byte origin and review tier: `native` (Native, authored and maintained by Panmorphic), `curated` (Curated by Panmorphic, naming upstream, immutable revision, licence and adaptation), `synthesized` (Synthesized by Panmorphic), or `community` (Community, naming an independent publisher and repository). Operator and private indexes cannot confer official badges, and local, modified or unverifiable installed copies never inherit an offer's badge.

The hub has three parts:

- **The index.** `hub/index.yaml` ships inside the npm package and lists every bundled package and accepted external row, each with its digest, domain, lineage, publisher, tier and licence. Signed remote index refresh uses the compiled root public key in [hub-keys.ts](../../src/domains/hub/hub-keys.ts) (see [The signed remote index](#the-signed-remote-index)).
- **The review process.** External packages enter as row files under `hub/community/`, pass the hub review job, and are listed at a review tier; [External and community packages](#external-and-community-packages) and `hub/TERMS.md` describe it.
- **Bundled packages.** `hub/packs/<kind>/` holds the packages published by `pancode`, each pinned by `pnpm hub:pin`.

Every package in the bundled index is available on a fresh installation, and none is installed automatically. Built-in tools, agents and playbooks work without installing any package.

## Browse and install

### Commands

```text
pancode hub search [query] [--kind skill|plugin|extension] [--domain <domain>] [--lineage native|curated|synthesized|community] [--provides skill|agent|prompt|playbook|mcp] [--user|--project] [--from <index.yaml>] [--json]
pancode hub list [--kind skill|plugin|extension] [--user|--project] [--all] [--from <index.yaml>] [--json]
pancode hub inspect <path|kind:name|name> [--user|--project] [--from <index.yaml>] [--json]
pancode hub components [query] [--kind skill|agent|prompt|playbook] [--source core|package|user|project|compat] [--all] [--json]
pancode hub inventory [--all] [--json]
pancode hub install <path|kind:name|name> [--user|--project] [--from <index.yaml>] [--force] [--dry-run] [--json]
pancode hub update <kind:name|name>|--all [--user|--project] [--from <index.yaml>] [--force] [--dry-run] [--json]
pancode hub enable <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]
pancode hub disable <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]
pancode hub remove <kind:name|name> [--user|--project] [--from <index.yaml>] [--dry-run] [--json]
pancode hub validate <package-path|skill-dir|SKILL.md> [--json]
pancode hub package <skill-dir> [--force] [--dry-run] [--json]
pancode hub register <path> [--user|--project] [--from <index.yaml>] [--force] [--json]
pancode hub import <path|github-tree-url> [--user|--project] [--format claude|codex] [--dry-run] [--json] [--yes]
pancode hub drift [kind:name|name] [--user|--project] [--json]
pancode hub refresh [--json]
pancode hub status [--json]
pancode hub remote confirm <url> [--json]
pancode hub sync [--json]
pancode hub push [--json]
```

`--kind` takes the three installable kinds (`skill`, `plugin`, `extension`) on `search` and `list`, and the four component kinds (`skill`, `agent`, `prompt`, `playbook`) on `components`. On `search`, `--provides` finds packages owning a component kind or an MCP server (`mcp`), `--domain` filters by browse domain, and `--lineage` filters by editorial lineage. `--from <index.yaml>` adds an index with highest priority. `-f` is short for `--force`. `--dry-run` is accepted by `install`, `import`, `package`, `update`, `enable`, `disable` and `remove`, and `--source` only by `components`, where it narrows loader diagnostics with the rows. `--user` and `--project` are mutually exclusive. `install` and `register` default to user scope; other mutations select the project copy when one exists, and an explicit scope selects exactly that copy. In `pancode help --json`, `hub search` and `hub refresh` declare effects `["read", "write-local", "network"]` because unscoped `hub search` (without `--from`) and `hub refresh` can fetch and cache the signed remote index.

Exit codes: 0 for success; 1 for an operational failure, an invalid package, a refused plan, a refused refresh, or a `drift` report that is not clean; 2 for a usage error such as an unknown subcommand or flag, both scope flags, or a bare `pancode hub`.

Each lifecycle mutation builds one reviewed plan, rechecks it inside the scope lock, refuses to break enabled dependents, and reports per-package outcomes with disk, component-admission and host-refresh facts kept apart. `--dry-run` prints the plan and does not install or change a package. A CLI never refreshes a running session: after a committed change, plain output ends on stderr with `A running session picks this up after /reload hub.`, or `A running session stops the old extension runtime until /reload.` (with `/trust` when project extension code changed) when the change includes an extension. A failed step prints `<operation> <ref> (<scope>) failed: <message>`. With `--json`, failures print `{ok: false, error}`.

### Install a package

```bash
pancode hub search research --kind skill
pancode hub inspect plugin:hpc --json
pancode hub install plugin:hpc --project --dry-run
pancode hub install plugin:hpc --project
```

`search` searches the catalog (omitting the query browses all, excluding installed-only copies whose catalog row disappeared) and answers with the `kind:name` references `install` takes. Scoped (`--user` or `--project`) and `--from <index.yaml>` searches skip automatic remote index refresh. Plain output prints `package`, `version`, `state`, `domain`, `lineage` and `trust`, with the description below; `hub search --json` emits `{entries, diagnostics}` (abridged example from `pancode hub search local-status --json`):

```json
{
  "entries": [
    {
      "kind": "extension",
      "name": "local-status",
      "version": "0.1.1",
      "description": "A small local status command and ambient status example.",
      "origin": "catalog",
      "publisher": "pancode",
      "license": "LicenseRef-PanCode-1.0",
      "tier": "core",
      "category": "developer-tools",
      "lineage": { "kind": "native" },
      "provides": [{ "kind": "extension", "name": "local-status" }],
      "provenance": { "kind": "bundled", "catalog": "<packageRoot>/hub/index.yaml" },
      "copies": [],
      "format": "portable"
    }
  ],
  "diagnostics": []
}
```

PanCode's self-development skills (`pancode-dev`, `pancode-test`) ship with the package and list like any other skill.

`inspect` reads a local package directory or an installed copy (the project copy first) and validates its manifest and contents, returning `valid: false` and exiting 1 when installed bytes or resources are invalid. For an uninstalled bundled or local catalog reference it checks both the content pin and that the manifest agrees with the catalog row's `kind`, `name`, `version` and `requires`, returning `valid: false` and exiting 1 on any mismatch even when the content pin matches; for an uninstalled external catalog reference it reports index facts without fetching the remote tree. The install review names the publisher, tier and licence, and the commit a remote source is fetched at. `--force` replaces an ordinary installed package and keeps edited files in a reported recovery directory; it never overrides a source pin, identity or version mismatch. Without `--force`, installing over an existing copy is refused with ``<ref> is already installed in <scope> scope; update it instead, or reinstall it with `pancode hub install <ref> --force` ``.

An existing local directory wins over an indexed name with the same spelling. A source that is neither fails with ``<source> is not a hub package or a local package directory; find the name with `pancode hub search` ``. Skills and plugins share one install namespace per scope (`plugins/<name>/`), so a replacement cannot switch between skill and plugin; extensions install separately under `extensions/<id>/` and may share a name with the plugin they serve. A GitHub URL that no index row names cannot be installed: use `hub import` for a reviewed import, or add a pinned row to your own index.

A package that requires other packages (`extensions["dev.pancode"].requires`, see [Package dependencies](authoring-plugins.md#package-dependencies)) brings them along. `install` plans every required package the target scope lacks as an earlier step, in dependency order and in the same scope, so a project install carries its requirements in `.pancode/` and a user install never leans on a project copy. Each required package goes through the same index row, pin, version, revocation and digest checks as the package you named. A required package that no index holds, a cycle, or a pin or manifest mismatch refuses the whole plan before anything is written, and the refusal names the reference, for example `hub_requirement_missing: plugin:absent, which plugin:x requires, is in no hub index`. A required package that is installed in that scope but disabled or broken refuses the plan with `hub_requirement_inactive: <refs>; enable or repair those packs in <scope> scope first`. The plan and the report name why each extra package comes along: the CLI line ends with `; required by plugin:x`, and the TUI review and the desktop app's plan show `Required by`. The install record in `state.json` keeps `requiredBy`, which stays outside the workspace-trust identity, and the project trust card and `pancode config trust plugins` list such a package as `data-analytics (required by plugin:x)`. Each package is atomic, so a later failure does not undo a requirement already installed. `disable` and `remove` of a required package are refused while an enabled package needs it, as in [Lifecycle](#lifecycle).

### Install an extension

```bash
pancode hub install extension:local-status --user --dry-run
pancode hub install extension:local-status --user
```

The review reads the manifest alone, without loading any pack code, and lists what the extension may do: commands, events, hooks, runtime tools, interface slots, workspaces, the prompts it takes over, the host state it keeps, the content and files it may read and write, and whether it may run programs or use the network, followed by the envelope's SHA-256. An update leads with what the new envelope adds. The install records the envelope digest beside the content digest, and an extension whose envelope does not match the recorded digest stays inactive until the operator reinstalls and reviews it. An extension that serves a plugin shows that plugin in its detail, and the plugin shows its extension; installing one never installs the other. See [Extensions](harness-extensions.md).

### Lifecycle

```bash
pancode hub disable plugin:hpc --project
pancode hub enable plugin:hpc --project
pancode hub drift plugin:hpc --project
pancode hub update plugin:hpc --project --dry-run
pancode hub update --all
pancode hub remove plugin:hpc --project
```

- `drift` reports each installed copy's expected and observed digest and source, and flags copies that differ from their pin, are missing from disk, or lack a verified pin; without a reference it checks every installed copy and exits 1 unless all are clean. A corrupt, unreadable or invalid install ledger (`state.json`) in a checked scope also emits a scoped diagnostic and exits 1, while an absent ledger is clean and exits 0. `drift` never blesses edited bytes. A drifted copy lists as `damaged` and does not load. `pancode hub update <ref> --force` restores the recorded source and keeps edited files in a recovery backup; `enable` alone cannot repair drift.
- `update` moves a catalog copy to its index row's version and pin, and requires its dependencies to be installed and enabled. A prerelease catalog version is never offered as an update over a stable installed copy. `update --all` updates every copy its row has moved past and skips extensions, naming the command for each, because each extension update needs its own envelope review. A local install updates from its recorded source directory. Update and replacement keep a disabled copy disabled. When the updated package ships a `CHANGELOG.md`, a committed update prints its sections newer than the replaced version, up to the version written, under `what changed in <ref> (<scope>) since <version>:`. With `--json` the update result carries that text as `changelog` (null when there is none), and `update --all` carries it on each result.
- `disable` and `remove` refuse when an enabled dependent would lose a requirement. Removal keeps edited content and reports the recovery path. An installed copy stays addressable after its index row disappears.

### Package egress presets

A plugin or skill manifest may request built-in network egress presets (`npm`, `pypi`, `github`, `crates`, `go`) through `extensions["dev.pancode"].egressPresets` ([The PanCode namespace](authoring-plugins.md#the-pancode-namespace)); arbitrary hosts and unknown names are refused by validation. `pancode hub inspect` lists declared presets.

- **Install, update and enable (user scope).** When a user-scope install, active-copy update or enable includes presets missing from `safety.egress.main.presets`, the review names each preset and its exact `host:port` origins. In the CLI, an attended terminal prompts `Add <presets> to safety.egress.main.presets in user settings? [y/N]`; unattended runs, `--json` and `hub update --all` leave user settings unchanged and print how to grant the presets later. In the TUI review overlay, `Enter` approves the package and adds the presets, and `k` (`skip egress`) applies the package without editing user settings. Updating a disabled copy keeps it disabled and does not request egress grants until it is enabled. Workers' egress (`safety.egress.workers`) is never modified.
- **Project scope.** A project-scope package never modifies user settings; the review prints the requested presets as `project-ignored` with how to grant them yourself if needed.
- **Disable and remove (user scope).** PanCode records which presets a user-scope package added in its install record (`egressPresetsAdded`). On disable or remove, any preset still declared by another enabled valid compatible user package stays in place (and provenance transfers to that surviving package), and any preset the operator already had before install is kept as operator-set. Only presets this package added with no remaining declaring package are offered for removal (`[y/N]` in CLI, `Enter` to remove or `k` `keep presets` in the TUI review overlay).

### Bundled packages

Clean installs do not auto-install specialist packages: [`hub/defaults.yaml`](../../hub/defaults.yaml) is empty (`defaults: []`). The domain plugins (`plugin:data-analytics`, `plugin:hpc`, `plugin:literature`, `plugin:life-science`, `plugin:science-data`, `plugin:ts-simplify`) remain bundled in the package catalog and install offline on request through `/hub` or `pancode hub install <kind>:<name>`. In attended sessions with `pancode_hub` reachable, Panos sees uninstalled bundled packages in `# Catalogs` and proposes installing one only when a task clearly benefits, never installing on its own.

A foreign package (from `hub import` or `interop adopt`) cannot be updated or force-replaced: remove it and review a new adoption. Its skills and prompts load only while `integrations.hub.trustProjectImports` is true; see [interoperability](interop.md).

### Import

`hub import <path|github-tree-url>` reviews a portable, Claude Code or Codex plugin, or a bare skill directory, from a directory or a `https://github.com/owner/repo/tree/ref/path` URL. Skills keep their text and frontmatter names, command Markdown becomes prompts, and Claude agents become read-only PanCode agents. A bare skill whose instructions use a script the import cannot copy is refused; `hub package` keeps it instead. Hooks, MCP, LSP, scripts and host settings are reported and never activated, and the source is never changed. `--format claude|codex` picks between two hidden manifests. Import defaults to user scope.

On a terminal the command asks `Import this plan? [y/N]`; `--yes` approves, and without a terminal or approval nothing is installed. The package installs with `trust: foreign`, so `integrations.hub.trustProjectImports` decides whether its skills and prompts load. An import never approves workspace trust. In a session, `/hub import <path-or-url>` opens the same review.

### Register a local package

```bash
pancode hub validate ./lab-workflow --json
pancode hub register ./lab-workflow --project --json
pancode hub install plugin:lab-workflow --project
```

`register` validates a local package and writes its identity, version, digest and source into the selected scope's own index without installing it; replacing a registration needs `--force`. `hub package <skill-dir>` writes a `plugin.json` beside a bare skill's `SKILL.md` so an ordinary install keeps the files it bundles; `--dry-run` prints the manifest instead.

## The hub browser

**Alt+L** (`pancode.hub.toggle`) or `/hub` opens the fullscreen hub browser with two tabs, **Browse** (grouped by primary work domain, excluding delisted copies) and **Installed** (installed copies and components, including delisted copies); Alt+L inside it returns to the composer draft. `/hub skills`, `/hub plugins` and `/hub extensions` open Browse filtered to that installable kind, while `/hub agents`, `/hub prompts` and `/hub playbooks` open Installed filtered to that component kind. `/hub interop` opens local-agent discovery and reviewed adoption. In Browse, an extension that declares `plugin: <name>` in the same domain folds under its partner plugin as one discovery entry while keeping separate typed refs and separate capability-envelope review (and stays directly addressable under `/hub extensions` or `f`). In Installed, each copy shows its actual state, version, origin, diagnostics and recorded digest, and displays an official catalog `lineage` badge only when its receipt origin, version, recorded digest and observed bytes positively match the official catalog row. Keybinding overrides are in [commands-and-modes.md](commands-and-modes.md).

| Key | Action |
| --- | --- |
| `/` | Focus search; Enter returns to the list, and Esc clears search before closing |
| Left / Right | Switch between Browse and Installed tabs |
| `b` | Toggle Browse and Installed |
| `d` | Cycle primary browse domain filter (Browse) |
| `f` | Cycle kind or component selector filter |
| `l` | Cycle editorial provenance (`lineage`) filter (Browse) |
| `s` | Switch user/project action scope |
| `Enter` | Open an installed package's members (on an uninstalled catalog offer, shows its catalog hints; other rows do not open inspection) |
| `c` | On a paired plugin with one companion extension, review installing that extension or focus it in Installed |
| `Tab` | Show or hide the detail pane when the layout is too narrow to keep it beside the list |
| `v` | Use the selected component: prepare its invocation in the composer; a playbook opens its `/fleet run` approval preview |
| `i` | Review installation (the first review already includes any missing requirements in dependency order) |
| `u` | Review update |
| `e` | Enable or disable the selected installed copy |
| `x` | Review removal |
| `n` | Open notices |
| `o` | Open local-agent discovery and reviewed adoption |
| `r` | Reread the inventory |
| `Esc` | Close or cancel |

`/hub inspect <ref>`, `/hub install <ref>`, `/hub update <ref>`, `/hub enable <ref>`, `/hub disable <ref>`, `/hub remove <ref>` and `/hub import <path-or-url>` open the browser on that package with the review of the same operation `pancode hub` would apply, with an explicit `--user` or `--project` when needed. A verb the row cannot take shows the reason as a notice. Nothing is written until the review is accepted.

The review shows dependencies, affected dependents, fallback behaviour and recovery; `Tab` reveals paths and digests, and Esc cancels and releases staged sources. The outcome reports committed, failed and unattempted steps, disk verification, resource admission and session refresh separately. A failed refresh does not undo a committed write, and `R` retries the refresh without repeating the change. Drift inspection stays in the CLI (`pancode hub drift`).

## Scopes and installed state

Skills and plugins install beneath `<configDir>/plugins/<name>/` at user scope or `<cwd>/.pancode/plugins/<name>/` at project scope, and each scope's `plugins/state.json` requires kind, source, structured origin, trust, publisher, install time and verified SHA-256 digest on every install receipt (`readInstallRecord` in [state.ts](../../src/domains/plugins/state.ts)). A catalog install records its catalog reference (`plugin:<name>` or `skill:<name>`) as the source, even when the index row resolved to a directory on this machine, so an update resolves the catalog again and a project's state file holds no path of the machine that installed it; a URL source is recorded as given. Every catalog install receipt records the catalog `index` (`bundled`, `remote` or `operator`) on `origin` (and non-catalog origins must omit `index`); a receipt without that `index` or any other required field is refused as invalid. An extension installs beneath `<configDir>/extensions/<id>/` or `.pancode/extensions/<id>/`, with its own `extensions/state.json` enforcing the same required source, structured origin (with catalog `index`), publisher, install time and SHA-256 content digest plus its approved envelope digest (`readInstallRecord` in [listing.ts](../../src/domains/extensions/listing.ts)).

`hub list` lists installed copies across skills, plugins and extensions (including copies whose catalog row disappeared), printing `package`, `scope`, `version`, `state`, `trust` and `origin`; pass `--all` to include healthy shadowed copies. `hub list --json` returns `{copies, diagnostics}` with one installed copy per row (`ref`, `kind`, `name`, `scope`, `root`, `version`, `description`, `state`, `enabled`, `valid`, `compatible`, `effective`, `loadable`, `trust`, structured `origin`, `format`, `publisher`, `recordedDigest`, `observedDigest`, `installedAt`, `diagnostics`, plus `plugin` and `tools` for extensions and `remedy` when inactive; abridged example for a catalog-installed project `plugin:hpc`):

```json
{
  "copies": [
    {
      "ref": "plugin:hpc",
      "kind": "plugin",
      "name": "hpc",
      "scope": "project",
      "root": "<workspace>/.pancode/plugins/hpc",
      "version": "0.5.2",
      "state": "loadable",
      "enabled": true,
      "valid": true,
      "compatible": true,
      "effective": true,
      "loadable": true,
      "trust": "trusted",
      "origin": { "kind": "bundled", "catalog": "<packageRoot>/hub/index.yaml" },
      "format": "portable",
      "publisher": "pancode",
      "diagnostics": []
    }
  ],
  "diagnostics": []
}
```

Copy states are `loadable`, `disabled`, `untrusted`, `shadowed`, `invalid`, `incompatible` and `damaged`; broken, untrusted and disabled copies stay listed for repair or removal, while healthy shadowed copies appear with `--all`. When both scopes hold a valid copy, the project copy wins, and a disabled project copy still suppresses the user copy.

Disabling a package adds it to the `disabled` list and deletes no files. Resource discovery rechecks installation state on every read ([resources.ts](../../src/domains/plugins/resources.ts)), so disabling, removal, digest drift and revocation take effect without a reload, while additions and replacements need `/reload hub`. `/reload hub` prints a `Hub (generation <N>)` section counting packages added, removed, modified and unchanged. Extensions reload with `/reload extensions` and never from `/reload hub`.

## Workspace trust for project packages

Project skills and plugins install under `.pancode/plugins/` with state in `.pancode/plugins/state.json`, so their digest check proves integrity, not consent. They load only after the operator approves that file for the workspace (`pancode config trust plugins`) and reload with `/reload hub`. Project extensions install separately under `.pancode/extensions/` with state in `.pancode/extensions/state.json`, approve through their own workspace-trust surface (`pancode config trust extensions`), and reload with `/reload extensions` or `/reload`. User copies are unaffected.

```bash
pancode config trust plugins                  # review package identities (read-only)
pancode config trust plugins --hash <sha256>  # approve the reviewed identities
pancode config trust plugins --revoke         # withdraw the approval
```

Until the surface is approved, every project copy is blocked: its components do not load, it satisfies no dependency, and it neither shadows nor suppresses a user copy. A blocked copy stays listed; an enabled, otherwise valid copy reads `untrusted` in `hub list` (with remedy `pancode config trust plugins` for skills and plugins, or `pancode config trust extensions` for extensions), and `hub inspect` shows `trustBlocked: true`.

Approval records each package identity: id, content digest, source, origin, trust flag, envelope digest and kind. Reinstalling the same identity, disabling or removing preserves consent; enabling an unapproved identity or changing one, even only its source, needs approval. `/reload hub` applies a new `plugins` approval to a running session; a new `extensions` approval requires `/reload extensions` or `/reload`. The command grammar is in [commands and modes](commands-and-modes.md#project-trust).

An operator project install through the CLI, the browser or the GUI approves the records it wrote when the workspace had no plugin state or its state was already trusted. The approval lands before the install reads the copy back, so the install result, `pancode config trust plugins` and `pancode hub inventory` report the same verdict. An import, `interop adopt` or a skill install offer never approves it. A task worktree that PanCode created inherits its origin's approval when its enabled identities are covered, or its state file is byte-identical to the approved origin; a hand-made worktree does not. Source: [workspace-trust.ts](../../src/core/workspace-trust.ts).

## Indexes

PanCode merges these indexes, a later one overriding an earlier row with the same `kind:name`:

1. The bundled `hub/index.yaml` in the installed package.
2. The last verified remote index, while it is current (see below).
3. The user index: `integrations.hub.catalog`, default `<configDir>/hub.yaml`.
4. The project index, `.pancode/hub.yaml`.
5. An index given with `--from`.

Installed packages whose catalog row disappeared still appear in `hub list`. Delisting does not erase receipt provenance; the origin reads `unknown` only when no valid install receipt is available (an install receipt missing required fields such as a catalog origin's `index` is refused as invalid).

### Rows

An index is JSON or YAML, either an `entries` object or a list. Every row needs `kind`, `name`, `description`, `version` (Semantic Version), a source and `sha256` (64 lowercase hex characters). Optional fields are `requires`, `category`, `lineage`, `audit`, `triggers`, `provides` (up to 256 body-free `{kind, name, description}` hints, used for discovery only), and for an extension `plugin: <name>`, the plugin it serves.

The source is one of:

- `sourceUrl`, a path relative to the index. Bundled rows use `packs/<kind>/...`.
- `source: {repo, commit, subdir}`, with `repo` a `https://github.com/<owner>/<repo>` URL and `commit` 40 lowercase hex characters. PanCode fetches exactly that commit into a fresh stage with Git hooks off, refuses a checkout whose `HEAD` is another commit, and refuses a tree that does not match `sha256`.

Your own index may also give a GitHub tree URL as `sourceUrl`; its ref is resolved once with `git ls-remote` and the install records the commit. Opening the hub or registering a package never fetches remote content.

`requires` holds typed package references and must agree with the manifest's `extensions["dev.pancode"].requires`. Missing, malformed and cyclic dependencies are refused.

PanCode's official indexes, the bundled one and the verified remote one, hold a stricter schema. Every row names a `category` (one of the six browse domains), a `lineage` (`native`, `curated`, `synthesized` or `community`), a `publisher`, a `tier` and a `license` (an SPDX expression). A bundled row comes from `packs/` with publisher `pancode` and tier `core`. An external row uses `source`, names its own enrolled publisher (matching the GitHub owner, never `pancode`, with authorized SSH signing keys and repositories enrolled independently in `hub/community/publishers.yaml`), pins an SSH-signed commit verified against that publisher's enrolled key, and is `verified` or `listed`. Such a row may also carry `envelopeDigest` and `mcpDigest`, the digests of its extension envelope and its MCP declarations, and an install refuses a tree whose digests differ. A bundled row may carry `default: true`; see [Bundled packages](#bundled-packages). In your own user, project or `--from` index, `tier` and `lineage` are ignored while `publisher` is honoured.

### Tiers and publishers

| Tier | Which packages | Installs as |
| --- | --- | --- |
| `core` | Bundled packages, publisher `pancode` | `trusted` |
| `verified` | External packages that passed the full review, licence on the allowlist (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, MPL-2.0, CC-BY-4.0, CC0-1.0) | `trusted` |
| `listed` | External packages with a valid row, a reachable commit and a matching digest | `foreign`: skills and prompts load only while `integrations.hub.trustProjectImports` is true |

A licence outside the allowlist on a non-core row reads `licence: <id>` in `hub search` and the review, so it reads as a fact to check. A listing at any tier is not an endorsement, and review tier is independent of authorship `lineage`.

An installed package records its publisher: the row's publisher, else the GitHub owner of its source, else `local`. Installing an id that another publisher holds in either scope is refused before any fetch, with or without `--force`:

```text
hub_publisher_collision: <id> is installed from <publisher> (<scope>); remove it before installing <id> from <publisher>
```

### The signed remote index

The bundled index is fixed at release time. Signed remote indexes publish under `/hub-index/` on `gh-pages`, at `integrations.hub.index` (default `https://pancode.dev/hub-index/`; blank turns the remote index off). `HUB_ROOT_PUBLIC_KEYS` and `HUB_PQ_ROOT_PUBLIC_KEYS` in [hub-keys.ts](../../src/domains/hub/hub-keys.ts) compile the Ed25519 and ML-DSA-65 root public keys, and `hub/keys/signing.json` and `hub/keys/signing.mldsa65.json` hold their signed key certificates. Publication signs and clients require both chains across four files:

- `signing.json`, an Ed25519 key certificate signed by the compiled Ed25519 hub root key, naming the CI keys allowed to sign;
- `index.envelope.json`, an Ed25519 statement signed by a certified key that pins the index's SHA-256, its sequence, its commit and its expiry;
- `index.mldsa65.json`, a detached ML-DSA-65 companion sidecar embedding the root-certified ML-DSA-65 key certificate and signing the exact same statement bytes;
- `index.yaml`, the index itself.

```bash
pancode hub refresh [--json]
pancode hub status [--json]
```

`hub refresh` fetches all four files (`signing.json`, `index.envelope.json`, `index.mldsa65.json` and `index.yaml`) and keeps them under the state directory only when every check passes. It refuses a certificate, sidecar or statement that does not verify (`bad-root-signature`, `bad-signature`, `unknown-key`, `revoked-key`, `key-not-valid-now`), index bytes that differ from the statement (`index-hash-mismatch`), an expired statement (`expired`), a certificate or index sequence lower than the kept one (`certificate-rollback`, `index-rollback`), the kept sequence with different bytes (`sequence-reused`), a malformed or unreachable asset (`malformed`, `unreachable`), and a build missing either root key set (`no-root-key`). A refusal leaves the kept index, its sequences and its revocations as they were, prints one line, and exits 1:

```text
The hub index not refreshed (<reason>): <message>; keeping sequence <n>
```

When no verified index is kept yet, the line ends `no verified index kept` instead.

`hub search`, `hub install` and `hub update` check freshness when the last verification or refusal is older than six hours. A refusal there prints one `[pancode:hub]` line on stderr, and the command continues with what is kept. `hub status` prints the URL, whether this build has both Ed25519 and ML-DSA-65 root keys, the kept index and both certificate sequences, both signing keys, commit, expiry, the time of the last verification, the number of revocations and the last refusal.

Rows from the verified index are offered beside the bundled ones until its `expires` time. After expiry PanCode offers no remote row and says to run `pancode hub refresh`; installed packages keep loading and kept revocations still apply. A bundled package's remote row is offered only when this release ships the same tree; otherwise PanCode says to update PanCode for that package and the bundled row stays.

### Revocation

The bundled index and the verified remote index may each carry `revoked: [{sha256, reason, date}]`, and PanCode applies the union of both. A revoked digest is not offered, and `hub install` refuses it. An installed copy with that digest lists as invalid with `pack_revoked: <id> <sha256> revoked <date>: <reason>` and stops loading: a plugin's skills, prompts and MCP servers are withdrawn, and a running extension is stopped with `installation-revoked` at its next command or maintenance check (at least every 30 seconds while it runs). Revocation keeps applying while offline or after the index expires. Remove the copy, or install a version that is not revoked.

### Private index synchronization

A private index repository may opt into Git synchronization. Set `integrations.hub.sync: true` (default false), configure a Git remote named `hub` in the directory that holds the user index, and review it with `pancode hub remote confirm <url>`, which records `integrations.hub.remote` when empty and `integrations.hub.confirmedRemote`. The URL must be `https://`, `ssh://`, `file://`, a `user@host:path` address or an absolute path; `http://` is accepted only for 127.0.0.1, [::1] or localhost, and credentials in an `https://` URL, Git transport helpers and values starting with `-` are refused (`hub_remote_invalid`). `hub sync` runs `git fetch hub` and merges `FETCH_HEAD` with `--ff-only`; `hub push` runs `git push hub`. Disabled synchronization (`hub_sync_disabled`), a missing or unconfirmed `hub` remote (`hub_remote_unconfirmed`) and a confirm URL that differs from the configured remote (`hub_remote_mismatch`) are refused before anything changes. These commands move the index repository; they do not update installed packs.

## Science plugins

The bundled index carries four science plugins, published by `pancode` at tier `core`. None is installed automatically. Automatic core MCP trust applies only when a bundled `core` plugin's files match its pinned SHA-256 and its server launches a regular file strictly inside the pinned tree as `node ${PLUGIN_ROOT}/<file>` (with no interpreter flags ahead of the script); any other launch, including `uvx`, `npx`, arbitrary host executables, HTTP endpoints or non-core plugins, needs `pancode mcp trust <id>`. Package integrity, server trust and per-tool `toolActionClasses` answer separate questions. Each plugin's `README.md` under `hub/packs/plugins/<name>/` lists its setup, offline behaviour and the terms of any data source it queries.

| Package | Skills | Servers it uses | Needs |
| --- | --- | --- | --- |
| `plugin:hpc` (0.5.3) | `hpc-modules`, `hpc-parallel-io`, `hpc-darshan` | its own `hpc` | the cluster's Lmod or Environment Modules, Spack, Darshan, parallel HDF5 and MPI builds |
| `plugin:science-data` (0.5.3) | `science-data` | its own `catalog`; the built-in `data` tool and the `store` | a catalog file for searches outside the project |
| `plugin:literature` (0.3.7) | `citation-check`, `hypothesis-workflow`; requires `skill:arxiv-literature` | none; the skills pair PanCode's scripts and `researcher` subagent with the `pancite` server from `plugin:pancite` (tools classed `read`, plus PanCite's MCP resources, prompts and skills) | `plugin:pancite` and `uvx` on `PATH`; network for every lookup |
| `plugin:life-science` (0.1.4) | `pdb-structures`, `uniprot-proteins`, `pubchem-compounds` | none; `web_fetch` against the public, key-free RCSB PDB, UniProt and PubChem REST APIs | network for every lookup |

```bash
pancode hub install plugin:hpc --project
pancode hub install plugin:science-data --project
pancode hub install plugin:literature --project
pancode hub install plugin:pancite --project
pancode hub install plugin:life-science --project
pancode mcp list
pancode mcp trust pancite                        # launch and tool-surface trust
pancode mcp trust pancite --network              # allow sandboxed researcher workers to query PanCite
pancode mcp trust pancite --skill evidence-policy # or research-workflows, literature-review, bibliography-audit
```

Run `/reload hub` and `/reload mcp` (or `/reload`) in a running session afterwards so new skills and MCP server declarations take effect.

**HPC.** The pack ships one MCP server, `hpc`, bundled as `server.mjs`. `hpc-modules` finds modules and Spack installs through its `modules_*` and `spack_*` tools and plans the module loads a script needs; the load itself always runs in `bash`, because a load lives only in the shell that runs it. `hpc-parallel-io` gives correctness and tuning rules for parallel HDF5 and MPI-IO, checked by readback and Darshan counters. `hpc-darshan` summarizes a Darshan log through its `darshan_*` tools. A tool that cannot work on this host (no module tool, no Spack, no darshan-util) answers every call with the reason, and the skills fall back to `module`, `spack` and `darshan-parser` over `bash`. The pack makes no network calls of its own; `spack install` needs network or a mirror and runs only when the user asks.

**Science data.** The pack ships one MCP server, `catalog`, bundled as `server.mjs`. The `science-data` skill starts from the project [store](panstore.md): it lists tags, takes a dataset's path with `get`, and keeps results with `put`. It answers with PanCode's built-in `data` tool first (HDF5, NetCDF, Parquet, CSV and JSON, read-only) and only for analysis `data` does not do writes a short read-only h5py, netCDF4, pyarrow or pandas script for `run_script`, which records the command and each input's hash. Datasets outside the project come from that `catalog` server, which searches only the sources the operator lists in the catalog file its README describes; a fleet worker reaches a remote portal only after `pancode mcp trust catalog --network`.

**Literature.** The literature pack declares no MCP server and does not duplicate the scholarly workflows PanCite itself ships over MCP. Install `plugin:pancite` beside it to get the PanCite server, its read-only tools, its resources (`pancite://methodology`, `pancite://providers`, `pancite://workflows`), its prompts (`/pancite:literature-review`, `/pancite:bibliography-audit`) and its MCP skills (`pancite:evidence-policy`, `pancite:research-workflows`, `pancite:literature-review`, `pancite:bibliography-audit`). `citation-check` extracts BibTeX entries, DOIs and arXiv IDs offline with `extract_citations.py`, delegates verification to PanCite (following `pancite:bibliography-audit` or `pancite://methodology` when trusted, and using the `researcher` subagent for large bibliographies), falls back to `web_fetch` when the server is absent or untrusted, and prints a verdict report without editing the bibliography. With `plugin:pancite` installed, `arxiv-literature` also exports BibTeX, RIS or CSL-JSON and verifies arXiv IDs. Launch and tool-surface trust come from `pancode mcp trust pancite` (which covers its per-tool class map; see [Per-tool action classes](authoring-plugins.md#per-tool-action-classes-in-mcpjson)), worker network access from `pancode mcp trust pancite --network`, and MCP skill approval from `pancode mcp trust pancite --skill <name>`. PanCite builds its environment on first launch, which needs network once.

**Hypothesis workflow.** `hypothesis-workflow` turns a research question into ranked, testable hypotheses: intake through `ask_user`, literature grounding pairing PanCode's `researcher` subagent with PanCite's MCP skills and `citation-check` so every statement is cited or marked unsourced, independent council proposals, a testability ranking, the smallest experiment for each top hypothesis, and a hazard checkpoint. The bundled `hypothesis_slate.py` checks the slate offline. The workflow never picks the question or the hypothesis: it asks that choice as an [`operator_only`](tool-usage.md#askuser-host-owned-operator-interviews) `ask_user` question, which nobody answers for an absent operator, and a headless run ends with the ranked options. PanCode records each hypothesis in the project's [claims ledger](../architecture/evidence-and-memory.md#claims-ledger) as proposed and moves it only when the check it names runs; `pancode claims` reports that status.

**Life science.** Each skill answers from a live GET request and stamps the answer with the source's entry revision or release. Offline, each skill says the source could not be reached instead of answering from memory.

**Launcher pins.** A pack's digest covers its `mcp.json`, not what the launcher fetches. A `uvx` or `npx` version pin, such as `uvx --from pancite==0.5.1`, fixes the launcher's input, not the bytes it downloads: uv or npm resolves the package and its dependencies from its registry on first launch.

## Data analytics plugin

`plugin:data-analytics`, published by `pancode` at tier `core`, is the general plugin for tabular data analysis in Python. Its text is English only and it holds no dataset. It ships:

- Nine skills, each with its bundled script where it has one:
  - `analysis-project`: start a new analysis project by copying the plugin's pinned uv project into a folder you name, and sync it only when you say so; check read-only whether a folder is ready (`check_workspace.py`: uv, the pinned Python, `.venv` against `uv.lock`, Jupyter, `uvx` and pypi.org, one line each with the fix for macOS, Windows and Linux); and lay out a notebook that reruns top to bottom, with a prompt appendix.
  - `grain-check`: what one row is before counting or joining, and a decide, state, count pass over messy transactions (cancellations, negative quantities, missing IDs, zero prices, duplicates; `grain_report.py`).
  - `pandas-descriptive`: totals, margins, shares and per-order averages by group, each reconciled to the grand total.
  - `excel`: spreadsheet work in Python, from `VLOOKUP`, `SUMIFS` and PivotTables to pandas, `.xlsx` reading and writing, and when to use the data tool, SQL, the workbook server or pandas.
  - `charts`: an honest bar, line, histogram or scatter chart with its table printed first, as matplotlib PNG or Plotly HTML (`plotly_chart.py`, which exports a PNG through Kaleido only when Chrome is found).
  - `streamlit-app`: single- and multi-page Streamlit dashboards with shared cross-page filter state, theming and branding whose every KPI is checked headlessly against independent calculations with `verify_app.py`.
  - `tableau`: Tableau calculations and views in pandas, with `read_tableau_export.py` for Tableau exports (its repeatable `--total-label` names renamed grand-total rows to drop) and `check_direction.py` for Table Across against Table Down.
  - `modelling`: regression and classification against a baseline with leakage checks, k-means customer clusters, and monthly ETS forecasts checked on a holdout (`ets_holdout.py`).
  - `customer-analytics`: cohort retention, Pareto concentration and RFM segments (`cohort_table.py`, `pareto_rfm.py`).
- Data tool first: before any Python, the skills and agents ask the built-in [`data` tool](tool-usage.md#data-inspect-structured-files-through-the-gateway) for `inspect` (schema, `.xlsx` sheet names, SQLite tables) and `stats` (column profiles, exact conditional counts with `where`, and `group_by` totals with the grand total they reconcile to when `complete` is true, naming the sheet of an `.xlsx` file and passing `date_format` when a date column is ambiguous; `select` with `where` previews matching rows without claiming exact counts). pandas, Plotly and Streamlit are for joins, models, charts, notebooks and apps.
- Two MCP servers started through `uvx` in the project root: `duckdb` (`mcp-server-motherduck`, an in-memory database for SQL over CSV and Parquet files) and `excel` (`excel-mcp-server`, confined to the project root with `--allow-dir ${WORKSPACE_ROOT}`). Because both launch through `uvx` rather than from pinned tree bytes, neither receives automatic core trust; review and trust each server explicitly with `pancode mcp trust duckdb` and `pancode mcp trust excel`. Both carry `toolActionClasses`, which apply once the server is trusted so read tools run without asking and other tools follow normal approval. Package integrity, server trust and per-tool action classes are separate gates.
- Four agents under `native/agents/`: `data-analyst` plans and runs a reproducible analysis through `uv run` and names anything it did not check; `dashboard-builder` builds Plotly charts and Streamlit dashboards and ships one only after `verify_app.py` passes; `dashboard-reviewer` and `data-quality` are read-only reviewers of saved charts and dashboards against their numbers, and of grain, nulls, duplicates, dates and join keys with exact counts from the data tool. They appear in `pancode agents` and dispatch while the plugin is installed.
- The `analysis-project` skill's assets: a pinned [uv](https://docs.astral.sh/uv/) project (`pyproject.toml`, `uv.lock`, `.python-version`) with pandas, scikit-learn, statsmodels, matplotlib, Plotly, Streamlit, openpyxl and Jupyter, and an optional `export` extra with Kaleido, a `PANCODE.md` with the working rule prompt, code, result, check, interpret, and an empty `data/` with a README. The agent copies them when you ask it to start an analysis project; it writes no `.pancode/` settings and proposes any through `configure_pancode`.
- The `pypi` egress preset (`pypi.org` and `files.pythonhosted.org`), declared in `plugin.json` for `uv sync` and the first `uvx` launch of each server. A user-scope install shows it on the install card and adds it to `safety.egress.main.presets` only when you approve; a project-scope install never changes user settings and prints the preset with how to grant it ([Safety](configuration-and-connections.md#safety)).

`grain_report.py` and the run record step of the `modelling` skill also write [board facts](analytics.md#board-facts) for the Data and Experiment views.

## TypeScript simplify plugin

`plugin:ts-simplify`, published by `pancode` at tier `core`, carries one doctrine for behavior-preserving simplification of TypeScript and JavaScript. It is not installed automatically.

| Package | Skills | Agents | Needs |
| --- | --- | --- | --- |
| `plugin:ts-simplify` (0.1.2) | `ts-simplify` | `ts-simplifier`, a `workspace-edit` worker with the `git: worktree` allowance | the project's own typecheck, lint and test checks |

```bash
pancode hub install plugin:ts-simplify --project
```

The `ts-simplify` skill keeps features, public behavior, exact types and speed unchanged, and removes dead code, single-use abstractions, duplicate helpers, needless indirection, impossible-state branches and narrating comments. It lists the equivalence traps that make two forms differ (`||` against `??`, `await` inside `try`, key order, a lazy import made static), the anti-patterns it refuses and a checklist for each step. `/skill ts-simplify <target>` applies it in the main session for a file or two. For a directory or a branch diff, the skill dispatches `ts-simplifier`, which records a baseline for each check, makes one simplification at a time with the check that covers it, reverts a step that fails, commits only when the task allows it, and reports the candidates it declined with the behavior each would change. A project's own instructions outrank the skill.

## External and community packages

An external package lives in its owner's public repository and enters the hub in two steps: first, a maintainer independently enrolls the publisher, its authorized SSH signing key(s) (`allowedSigners`), and its allowed repository URL(s) in `hub/community/publishers.yaml`; second, the package enters as one row file, `hub/community/<publisher>/<name>.yaml`, naming the repository, one exact SSH-signed commit, the subdirectory, the tree digest, the domain (`category`), `lineage`, the licence and a tier. `pnpm hub:pin` and the hub review job verify the commit signature against the enrolled publisher key, refuse an unenrolled publisher, unapproved repository, bad signature or digest mismatch, and write the index row. A pull request from a fork may change one row file and nothing else, and the hub review job fetches the commit as data, validates it, recomputes its digests, and checks the licence and every `uvx` or `npx` launch pin. Independent submissions start at `listed` with lineage `community`; a maintainer moves a row to `verified` against the checklist in `hub/community/README.md`. `hub/TERMS.md` states what a listing promises, takedown and revocation.

The bundled index holds seven externally pinned rows, all published by `panmorphic` at tier `verified` with lineage `native` (separately released Panmorphic packages, not independent community work):

| Package | Licence | Provides | Source (repository at commit, subdirectory) |
| --- | --- | --- | --- |
| `plugin:panwrite` (1.4.2) | Apache-2.0 | seven academic research and writing skills (`panwrite-start-project`, `panwrite-plan-section`, `panwrite-write-section`, `panwrite-review-manuscript`, `panwrite-research-literature`, `panwrite-deliver-research`, `panwrite-manage-project`), eleven agents (`panwrite-argument-verifier`, `panwrite-citation-expert`, `panwrite-citation-formatter`, `panwrite-coherence-checker`, `panwrite-outliner`, `panwrite-plan-checker`, `panwrite-prose-polisher`, `panwrite-research-synthesizer`, `panwrite-section-planner`, `panwrite-section-reviewer`, `panwrite-section-writer`), two playbooks (`panwrite-plan-section`, `panwrite-draft-review`), the `/panwrite:` prompts and the `pancite` MCP server | `github.com/panmorphic/panwrite` at `b4cd76d2484e247b2d4c4c475e9c7aa26f241a34`, `pancode/plugin` |
| `extension:panwrite` (1.4.2) | Apache-2.0 | the PanWrite writing desk for `plugin:panwrite`: paper state, gates and a write guard that run in code | `github.com/panmorphic/panwrite` at `b4cd76d2484e247b2d4c4c475e9c7aa26f241a34`, `pancode/extension` |
| `plugin:keepindex` (1.4.1) | Apache-2.0 | a read-only search MCP server over indexed folders, vaults and collections, and the `keepindex-grounded-search` skill | `github.com/panmorphic/keepindex` at `8a642433a25d4d50dcea1b90fe025006b5b99503`, `pancode` |
| `plugin:zulipchat` (0.9.0) | MIT | an MCP server (`uvx zulipchat-mcp@0.9.0`) and the `zulipchat` skill: Zulip messaging, search and catching up on unread messages, and hand-off to Zulip agent bots | `github.com/panmorphic/zulipchat-mcp` at `b7ebf784592e487a0969a0e9db17ceea3c9f98e7`, `pancode` |
| `plugin:pantldr` (0.5.0) | Apache-2.0 | the PanTLDR MCP server (`uvx --from pantldr==0.5.0 pantldr-mcp`), which turns a file, folder, archive or documentation URL into a short brief with links back to the evidence, and the `pantldr` skill | `github.com/panmorphic/pantldr` at `23461fbf605511920863e46730421eda1e19ef8f`, `pancode` |
| `plugin:pancite` (0.5.1) | Apache-2.0 | the `pancite` MCP server (`uvx --from pancite==0.5.1`): scholarly metadata search, identifier resolution, reference checks and BibTeX, RIS or CSL-JSON export, key-free by default; the server the literature plugin's skills call | `github.com/panmorphic/pancite` at `1a86a3149ba17d403b8174b93a02b2d3c338d10f`, `pancode` |
| `plugin:panclip` (2.0.2) | Apache-2.0 | the `panclip` MCP server (`uvx --from panclip==2.0.2 panclip`): save, tag and find snippets across sessions; searching and listing are `read`, adding and removing are `execute` | `github.com/panmorphic/panclip` at `f4f47c840a500c6af4b4c5297205dfcd17a7760b`, `pancode` |

Installing a row fetches that exact commit. A server an external plugin declares stays untrusted until `pancode mcp trust <id>`.

## Skills

Skills are one installable package kind and use the same manifest, version, full-tree digest, origins, scope and lifecycle as plugins. `loadSkills` in [loader.ts](../../src/domains/hub/skills/loader.ts) selects the runtime skills. The SKILL.md format, discovery roots, collision order and trust rules are in [extensions-and-sharing.md](extensions-and-sharing.md#skills).

```bash
pancode hub search interview --kind skill
pancode hub install skill:plan-interview --project --dry-run
pancode hub install skill:plan-interview --project
pancode hub inventory --all --json
```

`/skill <name> [task]` invokes a skill, `/skill off` clears the session's skill tool-surface narrowing without erasing instructions already loaded, and bare `/skill` opens the hub browser on Installed skills. An unmanaged `SKILL.md` stays a valid runtime resource. A packaged skill installs from PanCode's shipped files without network access.

`/skill <name>` for a skill that is not installed but has an index row asks "Install and run" (user scope), "Install for this project and run", or "Cancel"; an accepted choice installs, reloads and runs the skill. The offer also comes when a folder of that name holds a skill that loads under another name. A name with no installed or indexed skill is refused as not installed or in the hub catalog, with the command that lists skills. A skill file that does not load is refused with its path and its mistake. The project choice does not approve workspace trust.

Among the bundled native skills, `skill:harden` (`hub/packs/skills/coding/harden`) audits a repository, runtime and optional hosts across five hardening surfaces (outbound traffic, listeners, trust roots, data at rest and agent boundaries), checks hybrid TLS and cryptographic primitives by call site, and delivers an evidence-grounded fix plan with verify and rollback steps. It bundles a read-only Node-builtin helper script (`hub/packs/skills/coding/harden/scripts/tls-probe.mjs`) that inspects the local Node runtime's first ClientHello key share (`--self`) or probes an explicitly opted-in host (`--host <host[:port]>`) without sending credentials or application-layer requests.

### What the model sees

`context(scope="skills")` with no `name` returns a bounded listing: ready skills in PanCode (a drifted one is marked `[drifted]` and warns `skill_drift` when loaded), skills supplied with `--skill <path>`, installed packs that provide skills, and marketplace skills not yet installed (omitted for workers, `--no-skills` runs and runs bound to an agent definition). It accepts `query`, `limit` (at most 200) and `offset`.

A pack's readiness reads `ready`, `requires trust`, `pending reload; run /reload hub`, `damaged`, `shadowed`, `disabled`, `incompatible` or `invalid`. Only `ready` skills are advertised. In `default` and `yolo` the model loads a ready skill itself with `context(scope="skills", name="<name>")`; loading narrows the allowed tools and never grants one the host disallows.

## Registry and pins

Every distributable byte is pinned by SHA-256, and the pins are generated, never edited by hand.

| File | Role |
| --- | --- |
| `hub/index.yaml` | The bundled index: one row per pack with its full-tree `sha256`, version, publisher, tier, licence, `triggers`, `audit` and `provides`, plus the `revoked` list. Installs resolve from it. |
| `hub/revoked.yaml` | The revoked digests `hub:pin` copies into the index. |
| `hub/community/<publisher>/<name>.yaml` | One community row file per pack. |
| `hub/packs/skills/registry.yaml` | Normalized skill-body hashes. An installed skill with `pancode-registry-id` provenance is compared with its hash at activation, and a mismatch warns of drift. Provenance evidence, not an installation pin. |
| `.claude-plugin/marketplace.json` | A projection of the pins for Claude Code, so another agent can install the packs from the repository. |

`pnpm hub:pin` validates every package under `hub/packs/<kind>/` and the authoring templates, requiring each package's kind to match its directory, identities to be unique, and every bundled ref to have a domain (`category`) and `lineage` in `BUNDLED_CATALOG_ASSIGNMENTS` (`scripts/hub/pin-hub.ts`). It refuses a package whose bytes changed since the last published baseline under the same version: bump the version in its manifest (`plugin.json` for a skill or plugin, or `pancode-extension.yaml` for an extension). It also refuses a package that holds a directory with no file under it, because Git does not carry such a directory and a clean clone would not match the pin. It refreshes the normalized skill evidence (the work of `pnpm hub:skill:pin`), verifies each external row's SSH-signed commit against `hub/community/publishers.yaml` and regenerates its row, writes `hub/index.yaml` with the revoked list, and regenerates `.claude-plugin/marketplace.json`. An external row that fails verification refuses to write any generated file and exits 1. `pnpm hub:check` repeats every stage offline without fetching, fails on a stale pin, and runs inside `pnpm lint`.

`hub validate` and `hub:pin` also check skill authoring: a missing linked local file is an error; missing bare companion paths, unknown skills in routing clauses and a body over 120 lines are warnings. An optional `metadata.pancode-verified-at` must be a valid date; a future date or one older than 180 days warns, and a `pancode-` metadata key PanCode does not read warns. Every hub `SKILL.md` holds [Agent Skills](https://agentskills.io/specification) fields (plus top-level `disable-model-invocation: true` as the single deliberate extension honored by Claude Code and Copilot CLI), with PanCode's own fields as quoted `pancode-` strings under `metadata`, and every hub `plugin.json` matches the Agent Plugins 1.0.0 manifest schema; `pnpm run lint` fails on either. A catalog skill carries `name`, `description` and `license` frontmatter and `pancode-registry-id`, `pancode-source-url` and `pancode-audit: "pass"` metadata; its version is its package's `plugin.json` version. Every bundled skill also declares `pancode-triggers`, the requests it serves separated by `;`: the skill reminder offers a skill with triggers only when the operator names it or reaches two thirds of one trigger's terms, and offers a skill without them on lexical rank alone.

The marketplace projection makes packs installable from the repository with `claude plugin marketplace add panmorphic/pancode`, then `claude plugin install <name>@pancode`. A pack is published there only when a peer host would load a real skill surface from it and nothing it would scan into a native component; `hub:pin` prints each pack it leaves out and why. See [coding agent interoperability](interop.md).

## Attended install rule

The `operating.skill-installs` fragment ([skill-installs.md](../../src/domains/prompts/fragments/operating/skill-installs.md)) is attended-only: the compiler adds it for TUI, GUI and ACP sessions whenever skills are usable, right after `operating.discovered-skills`. Headless `pancode run` prompts carry the discovery fragment without it, and worker prompts carry neither. It tells PanCode:

- Install only when the operator requests or approves it.
- Honour a `[Marketplace]` reminder's exact interview options; a declined installation settles the offer for this task.
- After an approved install, inspect readiness again and report `/reload hub` if the running session has not admitted the skill.
- `/skill` is an interactive command, not a shell command.
- Do not bypass integrity or import trust checks.

For an explicit operator request, the route is `pancode hub install kind:name --user|--project` through `bash` with operator approval; `--dry-run` previews it without installing or changing a package or prompting for approval.

### Marketplace offers

A marketplace offer is the unsolicited path, and it is local: the matcher in [promotion.ts](../../src/domains/hub/skills/promotion.ts) scores the operator's request against the pinned index with no model call and no network access.

- A whole-phrase match on an authored `triggers` entry (at least 4 characters), or an overlap of at least 3 distinctive name and description tokens, produces a `[Marketplace]` reminder. Both comparisons ignore case and accents and read a final sigma as σ, so a trigger matches with or without its accents. The model then asks with `ask_user` (header "Install skill"), offering exactly "Install for this project", "Install globally", "Not now" and "Never offer this skill". PanCode acts only on an answer bound to the offer and performs the install itself.
- Each skill is offered at most once per session. "Not now" pauses offers for the session; "Never offer this skill" persists in `<configDir>/skill-promotion-declines.json`, keyed by name and catalog version. A turn with narrowed tools, disabled skills, or `answer` or `proposal` mode gets no offer.
- A consented install passes `assertPromotionInstallSource`, which accepts only PanCode's own packs: the shipped index or `https://github.com/panmorphic/pancode/` URLs.
- Headless runs and ACP sessions get passive guidance (`install with pancode hub install <name>`) and no question. Workers never see offers.

## Operator ownership of installed skills

Active `.pancode/{skills,plugins,extensions}/` and `<configDir>/{skills,plugins,extensions}/` trees are operator-owned. Main and worker tool admission refuses model writes, edits, deletes and shell mutations there at autonomy `default` with reason `skill-authority`; reads stay allowed. At `yolo` the yolo floor still refuses them under PanCode's own config directory (`pancode-owned-state`), while the project's `.pancode/` trees are not protected. A model shell call is also inspected for the operator CLI:

| Model shell call | Disposition |
| --- | --- |
| `pancode hub install`, `import`, `package`, `update`, `remove`, `enable`, `disable`, `register`, `sync`, `push`, `remote` | Operator-only confirmation (`hub-confirm`, `SETTINGS_CONFIRMATION_RULE_IDS` in [routing-settings.ts](../../src/domains/safety/routing-settings.ts)): asks an attended operator in `default` and both `yolo` confinements (the safety judge never answers it), auto-denies when unattended or headless, and is blocked for dispatched workers. |
| `--dry-run` of `install`, `import`, `package`, `update`, `enable`, `disable`, `remove`; and `search`, `list`, `components`, `inspect`, `validate`, `drift`, `inventory`, `refresh`, `status` | Does not install or change a package (static `hub validate` inspects data without running code; unscoped `search`, dry-run install/update refresh checks, and `refresh` may update cached remote-index state); never asks. |
| `pancode archive import` without `--dry-run`, `pancode extensions test`, `pancode extensions validate` | Operator-only confirmation (`hub-confirm`) in `default` and both `yolo` confinements, auto-denied when unattended or headless, and blocked for dispatched workers. An import installs packages from an archive the model may have written, and `extensions validate` and `extensions test` execute a package's own code (unlike static `hub validate`). |
| `pancode interop adopt --yes`; any `pancode config trust` | Blocked at `default`. At `yolo` only `config trust` stays blocked, as part of the yolo floor (`trust-authority`), so the model never approves a project's surfaces. |

This is command inspection and tool admission, not an operating-system sandbox for arbitrary scripts. Draft skills outside active roots, for example `draft-skills/example/`; the operator can `hub validate` the draft, then register and install it.

## One inventory for the operator and the model

```bash
pancode hub components --json
pancode hub components verification --kind agent
pancode hub components --source core --all
```

`hub components` is the versioned, body-free read of the skills, agents, prompts and playbooks actually discovered: core components, loose user and project files, installed package members, and foreign files in interop compatibility roots. Each row carries its runtime name, owning package or source class, scope, origin, availability (`available`, `untrusted`, `invalid`, `shadowed`, `unavailable`) and, where usable, its invocation. `--all` adds internal diagnostic agents. It never fetches and never writes.

Human `hub inventory [--all]` lists runtime skills (with `--all` enumerating unmanaged files and every inactive installed skill or plugin copy without the JSON row cap), while `hub inventory --json` emits the fixed, body-free skills snapshot (version 1, at most 64 skills) for CLI consumers. The desktop Skills page reads inventory `resources` from the GUI server, and the model reads packages and resources through `gateway(op="call", capability="pancode_hub", args={})`, a bounded read with no install, activation or pin write; see [tool usage](tool-usage.md) for its arguments.

## Lifecycle receipts

Every committed install, update, enable, disable, remove, register and import writes a lifecycle receipt: the operation, the package kind and id, the content digest, the envelope digest for an extension, the scope, the source and the actor (`operator`, `model-confirmed` or `upgrade`). PanCode keeps the most recent 512 receipts in `hub-receipts.json` under its state directory (`recordLifecycleReceipt` in [hub-receipts.ts](../../src/core/hub-receipts.ts)). The hub detail pane and `/extensions` show a package's last lifecycle line.

## Authoring a package

Writing a plugin, extension or MCP server is covered in [Extension API (unstable)](sdk.md); manifest fields and the contributor journey are in [authoring-plugins.md](authoring-plugins.md#authoring-templates-and-contributor-journey). A bundled package goes under `hub/packs/<kind>/` and is pinned with `pnpm hub:pin`; an external package is submitted as one row file, as described in [External and community packages](#external-and-community-packages).
