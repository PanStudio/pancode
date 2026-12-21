Have `pancode run` write JSON to stdout, then let CI branch on its exit code. Give the job a timeout and a check to run after the edit.

::: note Version scope
The output contract is schema version 2, and `pancode schema run-result` prints its JSON Schema for the version you have installed.
:::

::: needs
- PanCode installed on the runner, with a model connection whose key comes from an environment variable.
- A repository with a test command.
- `jq`, to read the result.
:::

::: steps Build the job step by step
### Preview the run without calling a model

`--dry-run` prints what the run would do and exits 0. It opens no session, calls no model, and runs no check.

```sh
pancode run --dry-run --output-format json \
  --max-cost-usd 2 --timeout 15m \
  --verify "npm test" \
  "Fix the failing parser test." | jq '.plan'
```

The plan names the route, the tools the agent may use, the sandbox mode, the limits, and the checks. Put this in a pull request job to catch a bad flag before anything is spent. Check that `.plan.route.connection` is set.

### Ask for one result document

`--output-format json` prints one `run_end` document on stdout when the run is over. Progress and notices go to stderr, so stdout is the document alone.

```sh
pancode run --output-format json \
  --max-cost-usd 2 --timeout 15m \
  "Fix the failing parser test." > result.json
```

Use `--output-format stream-json` instead when another program should follow the run live. It prints one JSON event per line and ends with the same `run_end` document.

### Bound the run

Each limit is a flag, and each one stops the run with its own cause code.

```sh
pancode run --output-format json \
  --max-requests 40 --max-tool-calls 120 \
  --max-cost-usd 2 --require-priced \
  --timeout 15m --sandbox required \
  "Fix the failing parser test." > result.json
```

`--max-requests` and `--max-tool-calls` cap the main agent's model requests and tool calls. `--max-cost-usd` caps priced spend, and `--require-priced` refuses the run when a route it could reach has no price. `--sandbox required` refuses to start on a runner with no OS sandbox.

### Make the job fail when the work is not finished

By default a run that ends normally exits 0, whatever the agent says about its own work. Two flags turn an honest "not finished" into a failed job.

```sh
pancode run --output-format json \
  --verify "npm test" --fail-on-verify \
  --exit-code \
  "Fix the failing parser test." > result.json
```

`--verify` declares an acceptance check that PanCode runs itself after the turn, and `--fail-on-verify` exits 1 when it fails. `--exit-code` exits 1 with cause `incomplete` when the run was assessed as partly done or not done.

The agent declares how the turn ended, and PanCode records that claim beside its own assessment. A claim of done that left unvalidated changes or a failing check is assessed as partly done, so `--exit-code` fails it.

### Get a structured answer

When the next step needs data instead of prose, pass a JSON Schema. The answer must be one JSON object that matches it, and PanCode validates the object before the run exits 0.

```sh
cat > summary.schema.json <<'EOF'
{
  "type": "object",
  "required": ["fixed", "files"],
  "properties": {
    "fixed": { "type": "boolean" },
    "files": { "type": "array", "items": { "type": "string" } }
  }
}
EOF

pancode run --output-format json \
  --output-schema summary.schema.json \
  "Fix the failing parser test and report which files changed." \
  | jq '.result.structured'
```

A mismatch gets one repair turn with no tools. If the answer still does not match, the run exits 1 with cause `schema_mismatch`. The schema's root must be an object, and a schema PanCode cannot enforce exits 2 before any model request.

### Read the result

Branch on the exit code first, then read the fields you need.

```sh
jq -r '.outcome' result.json            # succeeded, failed, canceled, timed_out
jq -r '.causes[].code' result.json      # why, most important first
jq -r '.result.text' result.json        # the answer
jq '.verify.checks' result.json         # each --verify check and whether it passed
jq '.usage.total' result.json           # tokens and cost
```

`causes` is empty on success. On a failure or a stop it lists every reason as a code, usually with a message. `-o answer.md` also writes the answer to a file when the run exits 0.
:::

::: result What you should see
One JSON document on stdout, an exit code that matches its `exitCode` field, and a `causes` list that names the reason whenever that code is not 0.
:::

## Exit codes a job can branch on

::: compare
| Exit | Meaning | Typical cause codes |
| --- | --- | --- |
| `0` | The run settled and succeeded | none |
| `1` | The run failed, or a flag you set turned an unfinished result into a failure | `verify_failed`, `schema_mismatch`, `incomplete`, `context_overflow` |
| `2` | A usage or setup error, before any model request | `empty_task`, `schema_unsupported`, `session_live` |
| `3` | A request nobody could approve, with `--on-permission fail` | `permission_required` |
| `4` | A limit stopped the run | `max_requests`, `max_tool_calls`, `max_cost_usd` |
| `124` | `--timeout` expired | `deadline` |
:::

Retry on 124 or 4 only after you raise the limit, because the same run will stop at the same place. An exit of 2 is a mistake in the job itself, so fail fast and fix the command.

## A GitHub Actions job

This workflow installs PanCode, connects a model from a repository secret, previews the run, then runs it with limits. The job fails when the run does not finish the work.

```yaml
name: agent-fix
on: workflow_dispatch

jobs:
  fix:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    env:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
    steps:
      - uses: actions/checkout@v4

      - name: Install PanCode
        run: |
          curl -fsSL https://pancode.dev/install.sh | sh -s -- --no-gui
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"

      - name: Connect a model
        run: |
          pancode configure --id ci --runtime anthropic \
            --model <model> --api-key-env ANTHROPIC_API_KEY
          pancode routes set main ci
          pancode config set safety.meteredCalls allow --scope user

      - name: Preview
        run: |
          pancode run --dry-run --output-format json \
            --verify "npm test" "Fix the failing parser test." | jq '.plan'

      - name: Run
        run: |
          pancode run --output-format json \
            --max-requests 40 --max-cost-usd 2 --timeout 15m \
            --verify "npm test" --fail-on-verify --exit-code \
            "Fix the failing parser test." > result.json

      - name: Report
        if: always()
        run: |
          jq -r '"outcome: \(.outcome)", "causes: \([.causes[].code] | join(", "))"' result.json
          jq -r '.result.text' result.json >> "$GITHUB_STEP_SUMMARY"
```

Replace `<model>` with a model id from `pancode models --connection ci`. The key stays in the secret: `--api-key-env` names the variable, and PanCode reads it when it calls the model. If the installer put the launcher somewhere else, `command -v pancode` after the install step shows where.

Because `pancode run` runs headless with no operator to answer prompts, metered pay-per-token routes such as an API key are denied by default. The `pancode config set safety.meteredCalls allow --scope user` command above enables metered calls in the runner's user `settings.yaml`; project settings cannot enable it.

## Limits to know

A headless run has no one to ask. Requests that would need approval are denied, and the turn goes on without them unless you pass `--on-permission fail`.

Metered pay-per-token routes require `safety.meteredCalls: allow` in user settings for headless runs. In interactive sessions at the default `ask` policy, **Allow once** covers one request or worker attempt while **Allow for this session** approves that connection for the session; headless runs deny them.

Subscription seats are not metered, and local-native runtimes or declared free routes are exempt unless the connection declares positive pricing rates.

`--max-cost-usd` bounds priced routes only. On a route with no price, stderr says the cap cannot bound it, and `--require-priced` turns that into a refusal.

Pass the task as an argument. `run` reads stdin only when you pass `-`, so a pipe into `run` without it is ignored.

## Next

[Run it unattended within limits](/tutorials/run-it-unattended-within-limits.html) covers read-only runs, yolo, and scheduled turns. The [exit codes and output guide](/docs/guide/exit-codes-and-output.html) lists every field and cause.

::: next
- [Run it unattended within limits](/tutorials/run-it-unattended-within-limits.html)
- [Automate with pancode run](/docs/guide/exit-codes-and-output.html)
- [How accounting works](/research/accounting.html)
:::
