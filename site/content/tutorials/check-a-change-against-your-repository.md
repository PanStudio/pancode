::: needs
- A Git repository with a test or build check it already declares, such as a package script or a CI step.
- PanCode with a model that supports tool calling.
:::

## Start with checks the project already owns

Ask Panos to use `verify` so you can trace the result to a script, build target or CI definition in the repository.

::: prompt
Run this project's test check through verify. Report its exit status, failures, and anything you could not check.
:::

::: capture tui-verify-table
:::

Check the command and working directory. If PanCode asks for approval, the **Effect** row explains what it expects the command to do. A denial is not a test failure.

::: note If the check never starts
A missing package manager, runtime or declared dependency can leave a check unavailable. Install what the message names and run the check again. In a task worktree the shared Git directory is read-only, so move `git fetch` out of the check.
:::

## Declare what particular changes require

A quality policy selects required checks by changed path. At the Git workspace root:

```yaml title=.pancode/quality.yaml
version: 1
rules:
  - id: source
    paths: ["src/**", "tests/**"]
    inputs: ["src/**", "tests/**", "package.json", "package-lock.json"]
    checks: [test]
    allowLimitations: false
```

::: steps
### Name the changes a rule covers

`paths` selects the rule: here, any change under `src/` or `tests/`.

### List every input the result depends on

PanCode checks these files for changes after the test. Include fixtures, configuration, helper files, and lockfiles; this example assumes the root package declares a `test` script and keeps npm's lockfile. A pnpm or Yarn project lists `pnpm-lock.yaml` or `yarn.lock` instead. `verify` runs a package script as `npm run <id>` either way.

### Name existing checks, not commands

`checks` refers to declared checks. A policy cannot insert an arbitrary shell command or bypass approvals.

### Decide whether limitations are acceptable

`allowLimitations: false` means a reported limitation does not satisfy the rule.
:::

PanCode does not write this policy for you. If the rule names the full test suite, a filtered run cannot satisfy it.

## Inspect freshness after editing

A later failure replaces an earlier pass. Changing the policy or the check definition also invalidates a pass.

If a worker edits a covered file after the pass, rerun the check before you accept the patch.

Required checks run through `verify` without argument or working-directory overrides. Declare subproject checks with the correct working directory in the supported catalog or a root script. The [quality-policy guide](/docs/guide/quality-policy.html) explains check identity and freshness.

::: capture tui-verify-result
:::

## Read the result where you work

On the web, the Session column's **Artifacts** card lists outputs and session records, **Changes** lists the files a turn changed, and **Evidence** appears once a run has a record. In the terminal, `/views` opens artifacts and run records.

::: capture tui-view-result
:::

Use `pancode evidence inspect <runId> --json` to trace the attempts, checks and review for one run. `pancode telemetry verify` checks the journals, not the behavior of the code.

::: limits What a snapshot misses
Source snapshots need a Git workspace at the repository root. They do not capture external datasets, installed dependencies or running services. If those affect the result, check them separately.
:::
