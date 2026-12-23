::: needs
- PanCode installed, with a connected model that supports tool calling.
- A clean Git repository with a test command.
- A small, specific task you could review by hand.
:::

::: steps Run the built-in playbook
### See what is available

```sh
pancode playbook list
```

`sdlc` shows as `setup` until the project declares the two commands it runs, `test` and `commit`.

### Declare the commands it runs

```sh
pancode playbook commands init
```

Review the commented commands in `.pancode/playbooks/commands.yaml`. Uncomment only those you want the playbook to run. For a project with an `npm test` script, use:

```yaml title=.pancode/playbooks/commands.yaml
version: 1
commands:
  test:
    argv: ["npm", "run", "test"]
  commit:
    argv: ["git", "commit", "-m", "{{commitMessage}}"]
```

### Check before you run

```sh
pancode playbook validate sdlc --var task="Add empty-input handling to the parser"
pancode playbook graph sdlc --var task="Add empty-input handling to the parser"
```

`validate` checks the agents, routes, budget and permitted paths without starting workers. `graph` prints the steps and loops. A failed preflight exits 2 before dispatch.

::: capture cli-playbook-graph
:::

### Run it

```sh
pancode fleet run sdlc --var task="Add empty-input handling to the parser"
```

The first line, on stderr, names the fleet root and plan hash. Each settled step prints one line. In another terminal, `pancode fleet status` shows the board and `pancode fleet events <root> --follow` follows the journal.

To keep your terminal, add `--detach`: the command returns once the fleet is recorded and prints its root id. `pancode fleet wait <root>` then prints the result and exits with the fleet's code. For a script, `--output-format json` prints one result document.

The steps work in your checkout, one after another, not in separate worktrees. The `suite` loop runs your `test` command from the checkout up to three times, and hands each of the first two failures back to the coder.

The command exits 0 only when every required step succeeded, no step was skipped, and every loop resolved. Any other finished run exits 1. A failed preflight, or an error in the scheduler itself, exits 2.

### Read what it committed

```sh
git log --oneline -3
git show --stat HEAD~2 HEAD~1 HEAD
```

The three `commit` steps commit the plan, the code, and the docs on the branch you have checked out, so there is nothing to merge or land afterwards. Review the diff before sharing the branch.

`pancode fleet land` is for something else: the task branch a worker dispatched with its own worktree keeps when its change was not merged. `pancode fleet land <run id> --discard` previews dropping such a branch and its worktree, and `--yes` deletes them.
:::

## Start it from the conversation

You can also ask Panos to run a playbook in a session. Name the folders it may read and change, and every step gets the same read roots, write roots and relevant paths.

A request that also sets expected outputs or checks for the whole playbook is refused rather than silently dropping them. A resumed playbook keeps the scope it started with.

To override a model for one run, add `--route <role=target>` to `pancode fleet run`. A step that names its own `route` keeps it.

## Make it yours

```sh
pancode playbook new parser-fix --from sdlc
```

This copies the built-in playbook to `.pancode/playbooks/parser-fix.md`, where you can change steps, agents, and limits. A resumed run replays a completed prefix of the same plan: `pancode fleet run <name> --resume <runId>`.

::: limits Boundaries
- Under `fleet run` nobody is attached, so a worker's ordinary ask is denied, not judged.
- One lock per Git checkout keeps two fleets out of the same workspace. A playbook whose steps run in their own worktrees can start beside a running plan.
- `pancode telemetry verify --run <run-id>` checks the record of a run. The journals are hash-chained and unsigned, so they show consistency, not who wrote them.
:::
