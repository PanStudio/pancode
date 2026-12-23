::: needs
- PanCode installed on the runner, with a model connection whose key comes from an environment variable.
- A repository with a test command.
- `jq`, to read the result.
:::

::: steps Build a job for a failing test
### Preview the run

`--dry-run` prints what the run would do and exits 0. It opens no session, calls no model, and runs no check.

```sh
pancode run --dry-run --output-format json \
  --max-cost-usd 2 --timeout 15m \
  --verify "npm test" \
  "Fix the failing parser test." | jq '.plan'
```

The plan names the route, the tools the agent may use, the sandbox mode, the limits, and the checks. Use the preview to catch a bad flag before spending anything. Check that `.plan.route.connection` is set.

### Capture one JSON result

`--output-format json` prints one `run_end` document on stdout when the run is over. Progress and notices go to stderr, so stdout is the document alone.

```sh
pancode run --output-format json \
  --max-cost-usd 2 --timeout 15m \
  "Fix the failing parser test." > result.json
```

Use `--output-format stream-json` instead when another program should follow the run live. It prints one JSON event per line and ends with the same `run_end` document.

### Limit time, calls and cost

Each limit is a flag, and each one stops the run with its own cause code.

```sh
pancode run --output-format json \
  --max-requests 40 --max-tool-calls 120 \
  --max-cost-usd 2 --require-priced \
  --timeout 15m --sandbox required \
  "Fix the failing parser test." > result.json
```

`--max-requests` and `--max-tool-calls` cap the main agent's model requests and tool calls. `--max-cost-usd` caps priced spend, and `--require-priced` refuses the run when a route it could reach has no price. Use a Linux or WSL 2 runner with working bubblewrap for `--sandbox required`. The run refuses to start without an OS sandbox.

### Make the job fail when the work is not finished

A normal exit alone does not mean Panos fixed the test. Require the test to pass and reject work assessed as incomplete:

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

Check the exit code first. If you need the complete answer, check `answerDelivery` too: `delivered`, `truncated` or `none`. A complete answer and passing tests are separate conditions.

```sh
jq -r '.outcome' result.json            # succeeded, failed, canceled, timed_out
jq -r '.causes[].code' result.json      # why, most important first
jq -r '.answerDelivery' result.json     # whether the full answer arrived
jq -r '.result.text' result.json        # the answer
jq '.verify.checks' result.json         # each --verify check and whether it passed
jq '.usage.total' result.json           # tokens and cost
```

`causes` is empty on success. On a failure or a stop it lists every reason as a code, usually with a message. `-o answer.md` also writes the answer to a file when the run exits 0.
:::

::: capture cast-headless-run
:::

## Retry a job without starting it twice

Give the main run a unique `--idempotency-key <key>` with `--output-format json`. Retry the same request with the same key while PanCode still has its record. A different request with that key exits 2. To check progress without starting anything, use:

```sh
pancode run --status key:<key>
pancode run --result handle:<handle>
```

Use the handle from the status response to read the result. Exit 75 means it is not ready. After the retention period (`--idempotency-ttl`, 24 hours by default), reusing the key can start a new run.

## Exit codes a job can branch on

::: compare
| Exit | Meaning | Typical cause codes |
| --- | --- | --- |
| `0` | The run settled and succeeded | none |
| `1` | The run failed, or a flag you set turned an unfinished result into a failure | `verify_failed`, `schema_mismatch`, `incomplete`, `context_overflow` |
| `2` | A usage or setup error, before any model request | `empty_task`, `schema_unsupported`, `session_live` |
| `3` | A request nobody could approve, with `--on-permission fail` | `permission_required` |
| `4` | A limit stopped the run | `max_requests`, `max_tool_calls`, `max_cost_usd` |
| `75` | A keyed run has no result yet | Check status again later |
| `124` | `--timeout` expired | `deadline` |
:::

## Put the job together

For GitHub Actions, replace `<model>` before running the workflow and store `ANTHROPIC_API_KEY` in repository secrets. Use a trusted checkout with `npm test` ready to run. The examples above show separate flag choices. This job combines them in one request.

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
        with:
          persist-credentials: false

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
            --max-requests 40 --max-cost-usd 2 --require-priced --timeout 15m \
            --verify "npm test" --fail-on-verify --exit-code \
            "Fix the failing parser test." > result.json

      - name: Report
        if: always() && hashFiles('result.json') != ''
        run: |
          jq -r '"outcome: \(.outcome)", "causes: \([.causes[].code] | join(", "))"' result.json
          jq -r '.answerDelivery' result.json     # whether the full answer arrived
jq -r '.result.text' result.json >> "$GITHUB_STEP_SUMMARY"
```

`--api-key-env` names the environment variable, not the key. In a headless job, PanCode denies metered calls by default. Only enable `safety.meteredCalls` in the runner's user settings if it may spend on this API. Project settings cannot grant that permission.

Use `--on-permission fail` to stop on a request nobody can approve. Otherwise Panos can continue without that call. Run `pancode schema run-result` for the full output schema.
