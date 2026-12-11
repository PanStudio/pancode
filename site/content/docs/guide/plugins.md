# Install plugins

Add reusable resources to your PanCode installation.

## Install a bundle of resources

A plugin bundles related skills, prompts, agents, playbooks and files. Search available plugins, then preview the HPC plugin before installing it:

```sh
pancode hub search --kind plugin
pancode hub install plugin:hpc --dry-run
pancode hub install plugin:hpc
```

The catalog ships with PanCode, but its content is not installed automatically. Add `--project` to keep a package in the current workspace; otherwise installation uses user scope.

Project packages load only in a workspace you have approved. A project install you run approves the packages it writes. Any other change to the project's package set, including one that arrives with a clone or a pull, stays listed but unloaded until you review it with `pancode config trust plugins` and run the approval command it prints.

A local bundle uses the same review flow:

```sh
pancode hub install ./my-plugin --project
```

## Keep the installed copy under control

```sh
pancode hub inspect hpc --json
pancode hub drift hpc
pancode hub disable hpc
pancode hub enable hpc
```

Installation records a digest covering the complete package tree (a local-directory install records its installed tree rather than a remote catalog pin). Drifted content is blocked from loading; `drift` checks installed bytes against the recorded digest rather than approving edits, and replacing modified bytes requires `--force`.

In the interactive TUI, open `/hub plugins` to browse plugins, press Enter on an installed copy for its members or on an uninstalled offer for catalog hints, and review lifecycle actions. Run `/reload hub` after changing recipes externally.

## Choose the right kind of extension

A plugin carries content. An extension is code that runs in its own process, declares everything it may do, and loads only after you approve those capabilities; manage it with `pancode extensions`. The runtime is sandboxed where the host has a backend. Project extensions also need `pancode config trust extensions`. See [the extension tutorial](/tutorials/write-an-extension-with-declared-capabilities.html). Adding or changing an extension's command tool needs a restart; `/reload hub` refreshes plugin content and never changes tool schemas.

See [PanHub](/docs/guide/panhub.html) for everyday PanHub controls. The full plugin guide covers private catalogs and package authoring.
