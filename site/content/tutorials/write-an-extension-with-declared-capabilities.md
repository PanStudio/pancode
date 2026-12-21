Write an extension when a pack of prompts or skills is not enough. Its code runs in a separate process. Start with a scaffold, test it, then review the capabilities it asks to use.

::: note Version scope
This guide describes runtime api 2. The runtime runs inside bubblewrap on Linux or Seatbelt on macOS when a backend exists. Check `/extensions` for the confinement your host gives it.
:::

::: needs
- PanCode installed, on Linux or macOS for a confined runtime.
- Node.js (`>=24.7.0 <26 || >=26.15.1`; Node 26.0.0 through 26.15.0 are rejected) and a little TypeScript. The scaffold includes an entrypoint and a test.
:::

::: steps Build, install and use the extension
### Scaffold a package

```sh
pancode extensions init lint-status --template status
```

This creates the package under `.pancode/dev/extensions/lint-status/` and prints the next commands; `--out` puts it elsewhere. The templates are `status`, `hook`, `panel`, `tool`, and `workspace`. Each gives you a manifest, a TypeScript entrypoint, and a test.

### Read the manifest

`pancode-extension.yaml` holds the declaration. PanCode discovers and validates it without importing or executing package code. The `runtime` block is the capability envelope, which is the part you consent to.

### Validate and test

```sh
pancode extensions validate .pancode/dev/extensions/lint-status
pancode extensions test .pancode/dev/extensions/lint-status
```

Tests can use the package's test host, which drives the same registration code the runtime uses, with in-memory state and a fake clock.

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

::: result What you should see
The extension listed with its confinement, and its status in the session. This shows it loaded under the approved envelope. It does not make the code safe, so review what you install as you would any dependency.
:::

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
- Without a sandbox backend, an extension runtime runs with your permissions.
- Dev extensions load in terminal sessions. The desktop PanHub page shows the terminal command for extension lifecycle actions.
- Reinstalling changed content needs a fresh approval.
:::

::: next
- [Add skills and plugins deliberately](/tutorials/add-skills-and-plugins-deliberately.html)
- [Install plugins](/docs/guide/plugins.html)
:::
