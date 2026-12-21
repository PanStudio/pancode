# Configuration essentials

Find settings layers, save scopes, and the full configuration reference.

## Prefer the Settings Center

Open `/settings` in a session, choose **Settings** on the desktop, or launch the settings screen from a shell:

```sh
pancode configure --settings
```

Configure, desktop Settings, and terminal `/settings` share seven areas: Models, Chat and display, Workers, Context and memory, Safety and limits, Workspace, and Advanced (terminal `/settings` adds **Everyday settings** first). Every key also works in `settings.yaml`, and `/routes` or `pancode routes` edits model routes across scopes. See [Connect a model](/docs/guide/configuration-and-connections.html) for the walkthrough.

## Know where a change is saved

| Layer | File or scope |
| --- | --- |
| User defaults | `settings.yaml` in PanCode's configuration directory |
| Shared project settings | `.pancode/settings.yaml` |
| Local project settings | `.pancode/settings.local.yaml` |
| Active session | The session/project/global choices offered by supported terminal controls |

Find the resolved locations on your machine:

```sh
pancode paths --json
```

`safety.sandbox` (`auto`, `required`, `off`) controls the OS sandbox for dispatched native workers' commands and for your own session's shell commands at `default`. `safety.egress.main` (`proxied` by default) and `safety.egress.workers` (`off` by default) control shell network egress.

Objects merge by key; arrays and scalars replace the lower layer. Credential-bearing keys in project settings are ignored, and project saves require trusted project settings.

## Notable user and context keys

| Key | Default | Scope and effect |
| --- | --- | --- |
| `window.restoreOnLaunch` | `false` | User layer only; reopens and resumes the previous PanCode window's saved tabs, sessions, and fleet host tabs on launch |
| `safety.meteredCalls` | `ask` | User layer only (`ask`, `allow`, `deny`); prompts on metered calls even under `yolo` (**Allow once** covers one request or worker attempt and re-prompts next time; **Allow for this session** approves that connection for the session), and denies headless metered calls unless `allow` |
| `context.homeMap.enabled` | `false` | Builds a bounded per-machine folder map under home and `context.homeMap.extraRoots` (skipping `context.homeMap.ignore`) for orientation, start-screen suggestions, and `/cwd` completion |
| `context.memory.surfaces.history` | `off` | Set `on` to enable idle Look back across opted-in earlier sessions in this repository for grounded lessons |
| `routeSets.<name>.description` | unset | Optional string shown in route set picker previews |

User-layer-only keys (`window.restoreOnLaunch` and `safety.meteredCalls`) ignore project overrides so repository settings cannot reopen tabs or authorize paid API spend without your consent. Subscriptions are not metered, and local-native servers and declared free routes are not metered unless the connection declares positive pricing rates.

Saved routes seed a new session. A settings write from another process does not redirect a conversation already running; use that session's model controls.

## Look up an exact key

For defaults, CLI flags, project file ownership and MCP trust, follow **Full guide on GitHub** at the end of this page. You can also ask PanCode to look up a key in its bundled documentation.

Settings validation is strict. If you have a version-1 file, move `settings.yaml` aside so the next `pancode` run writes a fresh version-2 file; for unknown keys in a version-2 file, run `pancode doctor --fix`. For connection and installation diagnostics, use [doctor](/docs/guide/doctor.html).

A session started in a repository subdirectory reads the repository's `.pancode/` settings, agents, skills, rules, hooks, and MCP servers. PanCode writes an allow-list `.pancode/.gitignore`, so authored files can be committed while generated files stay out. A blanket `.pancode/` rule in your own `.gitignore` still hides them.
