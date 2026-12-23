::: needs
- PanCode installed, with a connected model.
- A Git repository, and a task you can state completely in one prompt.
:::

::: steps Choose limits for the job
### Put your decisions in the prompt

Name the actions you want the safety judge to allow. For example, authorize a local commit but not a push:

```sh
pancode run --max-cost-usd 2 --timeout 30m \
  "Fix the failing parser test, run the test check, and commit on this branch. Do not push."
```

`--max-cost-usd` caps the priced spend this run adds. Reaching it stops the run and its workers with exit 4. Calls already in flight can pass the cap, and unpriced routes cannot be bounded, so pair it with `--timeout`, which exits 124 on expiry. The session ceiling, 5 USD by default, still applies.

`--require-priced` refuses a run that could reach a route with no price. `--max-requests <n>` and `--max-tool-calls <n>` cap the main agent's model requests and tool calls, and each exits 4 when reached. `--dry-run` prints the route, tools, and limits the run would use, then exits 0 without calling a model.

Headless runs deny metered pay-per-token calls by default because `safety.meteredCalls` defaults to `ask` and no interactive operator is present. Set `safety.meteredCalls: allow` in user `settings.yaml` (project settings are ignored) when unattended runs should use a metered API route.

::: capture cast-headless-run
:::

### Prevent workspace edits

```sh
pancode run --read-only "Which modules have no tests? Report paths."
```

`--read-only` is an enforced ceiling on the main agent, not a request. No file outside PanCode's home changes: writes are refused, and shell commands run only in a read-only sandbox.

### Stream it to another program

```sh
pancode run --output-format stream-json "Summarize the last five commits."
```

The stream opens with a `session` frame carrying its schema version and ends with one `run_end` frame. That frame holds the answer in `result.text`, the `exitCode`, the `outcome`, and the `causes` that ended the run. Read the result from it.

When you want only the result, `--output-format json` prints that `run_end` document alone, and `-o answer.txt` also saves the answer to a file when the run exits 0. `run --json` was removed; use `--output-format stream-json`.

Continue later with `--continue` or `--resume <id>`. Add `--fork` to branch a new session and leave the original as it was.

### Check missed approvals

In the terminal, an unanswered approval card is denied after `safety.unattendedAfterMs` (5 minutes by default) and the turn continues. An unanswered question closes with no answer and no option picked. Any key stops the countdown. When you return, `/decisions` shows what happened, and the exit summary counts it on an `Unattended` line.

### Schedule turns while idle

```text
/loop 30m Check the nightly build log and report anything new.
/loop 5m --command make check
/loop
```

A bare `/loop` lists the jobs, and `/loop pause`, `/loop resume` or `/loop cancel` with a job id controls one. With only one loop running, `/loop cancel` alone ends it after its current run, and `--now` aborts that run too. A loop runs only while its conversation is idle and never replays missed runs. The `--command` form polls a program directly, with no shell.
:::

::: result What you should see
Exit 4 means a limit such as the cost ceiling stopped it. `pancode telemetry why-stopped <session>` explains a stop afterward.
:::

## Read how a run ended

Stderr names the session and prints an `observed:` line that counts tool calls, refusals, writes, and checks, plus a one-line summary of the outcome, requests, tokens, and cost. A script should read the exit code or the `run_end` frame, not the prose answer.

When `--max-cost-usd` meets a route with no price, stderr says the cap cannot bound it; declare `connections[].pricing` to fix that.

`pancode schema run-result` prints the complete schema. Use `answerDelivery` to check whether a main run delivered the full answer, even if `outcome` says `succeeded`.

::: compare
| Exit | What it means |
| --- | --- |
| `0` | The run settled and succeeded |
| `1` | It failed: the model was unreachable, a worker did not deliver, or a refused call left the task undone. `--fail-on-verify` adds a failed `--verify` check |
| `2` | A usage error, including `--autonomy yolo` as root outside a container |
| `3` | At `yolo`, the safety judge blocked too many calls in a row; review the run, then `--continue`. Also `--on-permission fail` at the first request nobody could approve |
| `4` | A cost ceiling, `--max-requests`, `--max-tool-calls`, or at `yolo` an autonomous cap on tool calls, minutes, or tokens, stopped it; `--continue` resumes |
| `124` | `--timeout` expired; the run still settled and sealed |
| `130`, `143` | Ctrl+C or a SIGTERM stopped it |
:::

## Pick the right tool

::: compare
| When you want | Use | What still stops it |
| --- | --- | --- |
| One bounded task | `pancode run` at `default` | Judge, sandbox, cost ceiling, timeout |
| A long job you leave running | `pancode run --autonomy yolo` | Contained by default: the sandbox and judge stay on, and a call the judge does not allow is refused back to the run. Ceilings, timeout, the loop guard, and the tool budget also stop it |
| A recurring check | `/loop` in an open session | Pause or stop it; needs the session to stay open |
:::

::: note Headless permissions
`pancode run` does not inherit `yolo` from user settings. It requires `--autonomy yolo` on that run and exits 2 as root outside a detected container. For a command that needs your approval, switch to an interactive session.
:::
