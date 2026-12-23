## Browse what ships with PanCode

Open `/hub` in the terminal or press Alt+L. On the web, the PanHub page lists the catalog with an **Installed only** filter. In the terminal, **Browse** shows available content and **Installed** manages your copies.

`/hub skills` opens it on one kind, as do `prompts`, `agents`, `playbooks`, `plugins` and `extensions`. `/hub install <ref>` and the other verbs of `pancode hub` open the review that command would apply. `/hub interop` inspects the coding agents on your machine.

Inside PanHub, `b` switches between Browse and Installed and `s` between user and project scope. `i`, `u` and `x` open the review for installing, updating or removing the selected package; nothing is written until you apply it. `r` refreshes.

::: capture tui-hub-skill-tdd
:::

## Preview a small addition

::: steps
### Preview the install

Start with a resource you can evaluate, such as the shipped test-driven-development skill:

```sh
pancode hub install skill:tdd --project --dry-run
```

The plain output names the planned step and its scope. Add `--json` to see the rest of the plan: the destination, the version it writes, the source with its sha256, and the dependencies.

::: capture cli-hub-dry-run
:::

### Install it for this project

```sh
pancode hub install skill:tdd --project
```

Check `pancode config trust plugins` if the package is listed but does not load. A clone or pull can change what is installed. Review the files and use the approval command PanCode prints. If you installed from another shell, run `/reload hub`.

### Load it for one concrete task

```text
/skill tdd Add coverage for this parser before changing its behavior.
```
:::

::: capture tui-hub-installed
:::

## Choose project or user scope

::: compare
| Scope | Who it serves | What takes precedence |
| --- | --- | --- |
| Project | Everyone working in this repository | A matching project package, even when disabled |
| User | You, across projects | Used when the project has no matching package |
:::

## Try a plugin

A plugin bundles related resources. To see which skills and agents come with the cluster tools, preview the `hpc` plugin:

```sh
pancode hub search --kind plugin
pancode hub install plugin:hpc --dry-run
```

::: capture cli-hub-list-plugin
:::

Review the bundle before installing it, and add `--project` when it should belong to the workspace. Local bundles use the same review flow and can be checked with `pancode hub validate <path>`; the [plugin guide](/docs/guide/plugins.html) covers structure and lifecycle.

PanCode refuses to load a package if its files no longer match the installed digest. Use `pancode hub drift hpc` to check the files. To refresh the catalog, run `pancode hub refresh`; `pancode hub status` shows the last verification result.

Use `/skill off` to stop offering an active skill's tools. It does not erase instructions already in the conversation.

## Know when you need an extension

PanHub plugins provide portable recipes. [Extensions](/tutorials/write-an-extension-with-declared-capabilities.html) are code that adds runtime tools, hooks, or interface behavior through `pancode extensions`, and load only after you approve the capabilities they declare.

Adding tool schemas requires a new session; reloading recipes does not change them. Project extensions follow the same trust rule through `pancode config trust extensions`, and PanCode names any it ignored when a session starts.
