# Exercise a separate candidate

Run in the assigned worktree. Start a subshell; set `TMPDIR` to an existing, private task scratch directory outside the checkout, never system temp. Use a short path for Unix sockets. The example assumes that `LANE_SCRATCH` names that directory.

```sh
set -eu
TMPDIR=$(cd "${LANE_SCRATCH:?set to the private lane directory}" && pwd -P) || exit 1
case "$TMPDIR" in /|/tmp|/tmp/*) exit 1;; esac
test -w "$TMPDIR" || exit 1
export TMPDIR
candidate_home=$(mktemp -d "$TMPDIR/home.XXXXXX") || exit 1
test -d "$candidate_home" || exit 1
export HOME="$candidate_home"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state" XDG_CACHE_HOME="$HOME/.cache"
export PANCODE_HOME="$HOME" PANCODE_CONFIG_DIR="$HOME/config" PANCODE_DATA_DIR="$HOME/data"
export PANCODE_STATE_DIR="$HOME/state" PANCODE_CACHE_DIR="$HOME/cache" PANCODE_INTEROP_HOME=none
export COPILOT_HOME="$HOME/.copilot"
pnpm run build || exit 1
cli="$PWD/dist/cli/index.js"
node "$cli" hub inventory --json
```

`hub inventory` needs no provider. For repo discovery, compare that result in the worktree and in an unrelated checkout, using the same CLI and clean home. For **activation**, a permitted `context(scope="skills", name="pancode-dev")` or the operator's `/skill pancode-dev` requests a body. Inspect the load result and next model request for its source and instruction, not merely a readiness count or a self-report. This proves an explicit load. To check automatic checkout activation, start a fresh main session *without* requesting skills. Inspect the very first model request for both bodies. Repeat outside the checkout and with discovery disabled: neither should acquire them. A successful explicit load or a later model-initiated tool call does not prove startup activation.

For an authorized **live** smoke, use the scratch home provisioned for the route the operator, lead or project rule names. Keep only that connection, with no fallback. Use `--routes <set>` when a route set is specified; for an explicit connection and model, set the two shell variables below to those exact IDs. Stop and report a missing route, scratch home or credentials. Never print credentials, copy a whole profile, start sign-in, open a URL or use the real home.

```sh
node "$cli" run --read-only \
  --route "main=${smoke_connection:?missing named connection}/${smoke_model:?missing named model}" \
  --output-format json --timeout 2m --exit-code -- '<bounded observation task>'
```

Check that `run_end.route` matches the named route. Inspect the exit code, outcome, causes and the changed external state. An exit code for completing the turn is not proof of its claim. A loopback fixture (`tests/harness/openai-compat-fixture.ts`) lets you inspect the real request without a live account; label it fixture evidence. A faux worker is not proof of the SDK or network route.

- **TUI:** drive the workspace CLI in a new herdr tab with these overrides. Keep its pane ID, read the resulting display, quit and close only that tab. Without herdr there is no TUI observation.
- **Worker:** use a fresh dispatch or `run --read-only --agent <recipe>` for a read-only observation; check the recorded worker route. Main chat does not run that boot path.
- **ACP:** drive the built `acp` command over JSON-RPC stdio; `tests/contracts/acp-protocol.test.ts` shows the client and session lifecycle. Inspect protocol frames, not terminal rendering.
- **GUI:** use `gui --foreground --no-open --port 0` for a private candidate server, a scratch profile and the changed API or explicitly requested browser surface. Never start a real browser or sign-in flow as a side effect of a smoke.
- **Existing tests:** use the root pnpm scripts; `tests/harness/tmp-root.ts` isolates their temp roots. `tests/harness/scratch-env.ts` provides a fresh PanCode environment, `tests/harness/headless-run.ts` drives the built CLI. Do not create a test file for a one-off probe.

Bound the wait, shut down the child and remove only scratch resources created for this check. Never sweep a shared temp directory.
