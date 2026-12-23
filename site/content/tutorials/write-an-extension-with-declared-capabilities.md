::: needs
- PanCode installed. For OS isolation, use Linux or WSL 2 with working bubblewrap.
- Node.js (`>=24.7.0 <26 || >=26.15.1`; Node 26.0.0 through 26.15.0 are rejected) and a little TypeScript. The scaffold includes an entrypoint and a test.
:::

::: steps Build, install and use the extension
### Scaffold a package

```sh
pancode extensions init lint-status --template status
```

This creates the package under `.pancode/dev/extensions/lint-status/` and prints the next commands; `--out` puts it elsewhere. The templates are `status`, `hook`, `panel`, `tool`, and `workspace`. Each gives you a manifest, a TypeScript entrypoint, and a test.

### Read the manifest

`pancode-extension.yaml` holds the declaration. PanCode discovers and validates it without importing or executing package code. Check `runtime.api: 2` and read the `runtime` block. You will approve these permissions at install time.

### Validate and test

```sh
pancode extensions validate .pancode/dev/extensions/lint-status
pancode extensions test .pancode/dev/extensions/lint-status
```

If you adapted an older package, remove `cli`, `state.project`, command `alias` and `long` fields and the retired `runs`, `worktrees`, `verify` and `claims` services. PanCode rejects those declarations.

### Install and review

```sh
pancode hub install .pancode/dev/extensions/lint-status
```

The install prints what the package would be allowed to do, then records the digest of that envelope. If the manifest changes between review and apply, the install refuses and asks for a fresh review.

### Use and manage it

```text
/extensions
/reload extensions
```

`/extensions` shows each package's state, generation, failures, commands, and confinement. `/reload extensions` loads a reviewed install into the running session. From the shell, use `pancode hub list --kind extension`, and `pancode hub disable`, `enable`, and `remove extension:<id>`.
:::

::: capture cli-extension-validate
:::

If the extension does not appear in `/extensions`, check the validation output against `pancode-extension.yaml`. A successful validation does not replace a review of the code.

## Choose plugin or extension

::: compare
| You want to | Use |
| --- | --- |
| Share skills, prompts, agents, or playbooks | A plugin |
| Add a hook on a tool call, a runtime tool, a panel, or a timer | An extension |
| Add both, under one name | A plugin paired with an extension |
:::

A project's own extensions also need `pancode config trust extensions`. To try ideas without installing, a folder under `.pancode/dev/extensions/<id>/` is a dev extension for the terminal session, in a workspace whose project extensions you trust.

::: limits Boundaries
- Without the OS sandbox, a runtime still has the restrictions imposed by Node.js, but `net: false` does not block network access.
- Dev extensions load in terminal sessions. The desktop PanHub page shows the terminal command for extension lifecycle actions.
- Reinstalling changed content needs a fresh approval.
:::
