# Arena and climb

Give several models one task and vote blind, or improve one measured number and keep only real gains.

Both commands work in rounds. In a round, coders get the same task, each in its own copy of the project, and a winner is picked. Your checkout is never touched, and the result is a branch.

| You want to | Use |
| --- | --- |
| Improve something a command can measure | `climb` |
| Compare models on your own code, or get several attempts to choose from | `arena` |

In a session, `/arena` and `/climb` take the same words as the shell commands and run beside the chat.

## Declare the checks

A check is a command in `.pancode/verifiers.yaml`. A gate is a check that every change must pass to win. Commit the file and everything it names, because every round starts from a commit.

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

## Compare models blind

```sh
pancode arena "Make summary() in stats.py easier to read without changing any answer" \
  --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate correct
pancode arena vote <id> A
pancode arena standings
```

You see the changes as A and B, with a command that prints each diff. Who built which shows only after your vote. `tie` and `none` are votes too. `--pick judge` lets a model choose, and `--pick check` takes the best number.

A shell cannot show the approval card for a model you pay for by the token. Set `safety.meteredCalls: allow` in your user settings first.

## Improve a number, and keep only real gains

```sh
pancode climb "Make summary() in stats.py faster without changing any answer" \
  --check bench --metric wall_ms --direction min --rounds 5 --gate correct --max-time 30m
```

- **Noise:** the base is measured against itself first. If the number moves on its own, the climb stops before it starts.
- **Measurement:** the base and the changes are measured in turn, so a busy machine slows all of them.
- **Gain:** a change stays only when its gain reaches `--min-gain`, holds up over the repeats, and every gate passes.

## Limits, cancel and resume

`--max-time` stops at a time and `--max-cost-usd` at an amount spent. Ctrl+C cancels in a shell, and `/arena cancel <id>` or `/climb cancel <id>` in a session. `resume <id>` goes on, and the round that was cut off runs again.

A cost limit can be passed a little, because coders that are running finish.

## Take the result

```sh
git diff HEAD...pancode/climb/<id>
git merge pancode/climb/<id>
```

An arena leaves one branch for each round with a winner, `pancode/arena/<id>/<round>`.

Read the change before you merge it. The measured code runs inside your check, so it can print a better number than it earned. Use a gate you trust, and keep the sandbox on.
