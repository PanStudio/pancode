# Arena and climb

Give one task to several models, or to one model several times, and keep the best result on a branch. Both commands work
in rounds. In a round, 1 to 4 coders get the same task, each in its own copy of the project, and a winner is picked.

- **Arena** (`/arena`, `pancode arena`) has 2 to 4 coders. Every round starts from the same commit. You pick the winner
  without knowing who built what, or a judge or a check picks.
- **Climb** (`/climb`, `pancode climb`) improves one number. Every round starts from the last winner. A change stays only
  when the number really improves and every gate passes.

Neither touches your checkout, and in a session both run beside the chat. A session and a shell take the same words, which
`pancode arena --help` and `pancode climb --help` list.

A bare `/arena` or `/climb` opens a screen with this repository's arenas and climbs; `/arena list` and `/climb list` print
them. Enter opens a coder's answer and diff. `a` to `d` vote for a coder, `t` for a tie, `n` for none, `x` cancels and `r`
resumes. A vote and a cancel need the key twice. **Arena & Climb** in the web app starts, votes on, cancels and resumes the
same ones. There a vote opens when the whole arena has stopped.

## When to use which

| You want to | Use |
| --- | --- |
| Make something faster, smaller or more accurate, and a command can measure it | `climb` |
| Compare models on your own code before you choose one | `arena`, then `arena standings` |
| Get a second or third attempt at a change you judge by reading | `arena` |
| Take the best number out of several attempts, once | `arena --pick check` |

## Before you start

Every round starts from a commit, so commit your work first. A **check** is a command that `.pancode/verifiers.yaml`
declares. A **gate** is a check that every change must pass to win. Commit that file and the files it names too:

```yaml
version: 2
checks:
  - id: bench
    description: Time of summary() on a fixed input
    kind: command
    command: [python3, bench.py]   # prints {"wall_ms": 12.3}
    cwd: .
    timeoutMs: 60000
    tags: [benchmark]
  - id: correct
    description: summary() still gives the reference answers
    kind: numeric-compare
    command: [python3, check.py]
    reference: tests/reference/stats.json
    tolerance: { relative: 1.0e-9 }
    cwd: .
    timeoutMs: 60000
    tags: [correctness]
```

A check that measures prints one JSON object, and `--metric` names the key to read. All fields are in
[Project verifier catalog](tool-usage.md#project-verifier-catalog).

`pancode models` lists the names `--coder` takes. A shell cannot show the approval card for a model you pay for by the
token, so set `safety.meteredCalls: allow` first ([Metered API calls](sandbox-and-safety.md#metered-api-calls)).

## Example: an arena

```bash
pancode arena "Make summary() in stats.py easier to read without changing any answer" \
  --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate correct
```

When the round ends, PanCode shows the changes as A and B, each with its size and a `git diff` command that prints it.
Read them, then vote with a letter, `tie` or `none`. Only you can: PanCode refuses this command from a model.

```bash
pancode arena vote <id> A
```

Now it says who built which, and the winner is on a branch. `pancode arena standings` ranks the coders by the rounds they
won here. With `--rounds`, a session takes your vote on a round while the next one runs, and a shell once all are done.

`--pick judge` lets the model of your `verifier` agent choose, without knowing who built what. `--pick check` measures each
change once and takes the best number, even when it is no better than the start. A judge settles a tie. `--pick none`
chooses nobody: it compares how often each coder passed its `--gate`, and the tokens, time and cost of a run.

## Example: does this rule help?

```bash
pancode arena "Add a --json flag to the export command" --without PANCODE.md#tests --gate tests --max-cost-usd 10
```

Each of 8 rounds runs one coder with the section and one without it, both from your last commit. `--without` takes a
section (`PANCODE.md#tests`), a rule file that names no paths (`.pancode/rules/style.md`) or `skill:<name>`. At the end
`show <id>` prints a verdict and a table: how many runs passed the gate, and the median tokens, time and cost of a run.
Your checkout keeps the rule; only that one coder's copy goes without it. Standings leave these rounds out.

## Example: a climb

```bash
pancode climb "Make summary() in stats.py faster without changing any answer" \
  --check bench --metric wall_ms --direction min --rounds 5 --gate correct --max-time 30m
```

Without `--coder`, the model of your `coder` agent makes every attempt. A round that keeps nothing is normal: the next one
starts from the same commit.

## How a climb judges a change

1. **The base is measured against itself first.** The climb starts only when its number holds still enough to show the
   smallest gain. If it does not, make the check steadier or ask for a larger `--min-gain`.
2. **The base and the changes are measured in turn,** several times, so a busy machine slows all of them, not one.
3. **The gain must be large enough and hold up.** The middle gain must reach `--min-gain`, 5% unless you say otherwise,
   and its likely range must stay above zero.
4. **Every gate must pass** on the committed change, in a clean copy. If several changes qualify, the largest gain wins.
5. **The winner is measured a second time** against the base, and is kept only when the gain shows again.

At the end the result is measured against the commit you started from, and that gain is the one to quote.

From round 2 on, each coder also reads what earlier rounds changed, what that gained and whether it stayed. On
`resume`, `--hint "<text>"` adds what you want the coders of later rounds to know; it stays until you give another.
`--holdout <check>` names a second check that prints the same number. It is measured only when the climb stops, decides
nothing, and no coder is told of it, so it shows a gain that fits only one benchmark.

In both commands, a change to a file that a check names cannot win. Tests and their configuration are taken from the
commit you started from, so a coder cannot loosen them.

## Limits on time and money, cancel, resume

| You want to | Do this |
| --- | --- |
| Stop at a time | `--max-time 30m`. Coders that are still running are stopped. |
| Stop at an amount spent | `--max-cost-usd 5`. No new coder starts after it. A model without a known price is refused. |
| Cancel | `/arena cancel <id>` or `/climb cancel <id>` in the session that runs it, Ctrl+C in a shell. Leaving the session cancels too. |
| Go on | `resume <id>`. The round that was cut off runs again from its start. |

A coder that cannot start is left out of its round. When the others fail too, as in an outage, the rounds stop, and
`resume` runs that one again. `--max-time` on `resume` counts from now, and `--max-cost-usd` includes what was spent. A
limit that was reached needs a new one, which `r` cannot give. Resume is refused when a check changed since the start, and
when the arena or climb still runs, is finished or had a number too unsteady to start.

The exit codes are in [Exit codes and machine output](exit-codes-and-output.md).

## Where the result is

A climb leaves one branch, `pancode/climb/<id>`. An arena leaves one for each round with a winner,
`pancode/arena/<id>/<round>`. `show <id>` prints the branch and the command that takes it:

```bash
git merge pancode/climb/<id>
```

Read the change first with `git diff HEAD...pancode/climb/<id>`.

## What it cannot do for you

- **Code that prints its own number can win.** The measured code runs inside your check, so it can print a better number
  than it earned. Use a gate you trust, and read the change before you merge it. A climb without a gate keeps a change
  that breaks the code when its number improves, and warns you at the start.
- **A cost limit can be passed a little.** Coders that are running when it is reached finish, and so does the judge.
- **With the sandbox off, nothing holds measured code back.** With `safety.sandbox: off`, or on a machine without a
  sandbox, checks run changed code with your own rights. See [Sandbox and safety](sandbox-and-safety.md).
- **One round is one opinion.** Standings say something only after many rounds.
- **One number at a time.** A climb does not see what the number leaves out, so put that in a gate.
