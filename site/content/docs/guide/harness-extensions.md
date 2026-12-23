# Write and install extensions

Install and write extensions that declare what they may do.

## Plugin or extension

Use a plugin for content such as skills and playbooks. Choose an extension for code that runs in a separate process. Review its declared capabilities before approving it.

## Manage extensions

`hub install` prints what the package would be allowed to do and records the digest of that declaration. If the manifest changes between review and apply, the install refuses and asks for a fresh review. In a session, `/extensions` shows each package's state, commands, and confinement.

| Command | What it does |
| --- | --- |
| `pancode hub install <path\|extension:<id>> [--user\|--project]` | Review and install; user scope by default |
| `pancode hub list --kind extension` | List installed extensions and their state |
| `pancode hub enable\|disable\|remove extension:<id> [--user\|--project]` | Change one installed copy |
| `pancode extensions init <id> [--template <name>]` | Scaffold a manifest, entrypoint, and test |
| `pancode extensions validate <path>` | Check the manifest; print the envelope and its digest |
| `pancode extensions test <path>` | Run the package's `*.test.ts` files |
| `pancode extensions run <id> <command>` | Run one extension command headlessly |
| `pancode extensions services <id>` | Inspect or assign an extension's model and session token budget |
| `pancode extensions discover <path>` | Inspect a package directory without installing; print its manifests and diagnostics |

`enable`, `disable`, and `remove` act on the project copy when one exists, unless `--user` or `--project` selects one.

## Where packages live

User packages live under `<configDir>/extensions/<id>/`, project packages under `.pancode/extensions/<id>/`. A project package shadows the user package with the same ID, even when disabled, but only once you approve project extensions for the workspace:

```sh
pancode config trust extensions
pancode config trust extensions --hash <sha256>
```

The first is a read-only review; the second approves it. Until then a project copy lists as `untrusted` and the user copy keeps loading.

## What an extension can add

Extensions can add hooks at prompt submit and around tool calls, runtime tools the model can call, status lines, panels, and timer work. A `before_tool` hook can refuse a call.

At `api: 2`, a hook can pin one small context block that stays in the conversation, a tool can return a short `summary` with a `detail_ref` the model pages through on demand, and `runtime.promote` attaches up to four of the package's tools to every request.

Check confinement in `/extensions`. On Linux or WSL 2, look for a working bubblewrap backend. Without confinement the extension runs with your permissions.

Read the manifest's `runtime` block before approving it. Check the commands, hooks, tools with their action class, interface slots, content the runtime may see (`prompt`, `tool-args`, `tool-results`, `assistant-text`), file roots, and whether it may run programs or use the network.

Command tools under `capabilities.tools` run a `node` or `python3` script per call. The command runs inside your session's OS sandbox when admission contains the call, as it contains `bash` at `default`; otherwise it runs with your access. Prefer a runtime tool when confinement matters.

## Write one

```sh
pancode extensions init <id> --template status
```

PanCode 0.9.14 rejects manifests with `cli`, `state.project`, command `alias` or `long`, or the `runs`, `worktrees`, `verify` or `claims` services. Extensions cannot register a top-level CLI command or start a worker.

The templates are `status`, `hook`, `panel`, `tool`, and `workspace`. Follow [the extension tutorial](/tutorials/write-an-extension-with-declared-capabilities.html) for the whole path. A project's own extensions also need `pancode config trust extensions`.

The manifest, `pancode-extension.yaml`, requires `id`, `version`, and `description`:

```yaml
id: lab-guard
version: 1.0.0
description: Refuse writes to protected paths.
runtime:
  api: 2
  entrypoint: runtime/extension.ts
  commands:
    - { name: protect, description: Protect a path against write and edit calls. }
```

The code must register exactly what the manifest declares, and PanCode never installs dependencies. Run `pancode extensions validate` and `test`, then `pancode hub install`; a running session picks it up after `/reload extensions`.
