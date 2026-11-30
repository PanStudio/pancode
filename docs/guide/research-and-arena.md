# Research campaigns and the arena

PanCode has two ways to compare work by evidence instead of by impression:

- **`pancode research`** improves one measured number in your project, such as wall time, an error or a score. It
  runs PanCode's own agent again and again and keeps a change only when the measurement shows a real improvement and every
  correctness check still passes. It is the bundled first-party `extension:research` pack (`pancode hub install extension:research`); its
  [README](../../hub/packs/extensions/research/README.md) is its reference.
- **`pancode arena`** gives one prompt to 2 to 4 connection/model pairs side by side. You see their answers and diffs
  without knowing which model produced which, vote, and get standings from your votes. It is the bundled first-party
  `extension:arena` pack (`pancode hub install extension:arena`); its [README](../../hub/packs/extensions/arena/README.md) is its guide.

Research works headless with `--json`. It builds on the project verifier catalog, `.pancode/verifiers.yaml`
(see [Project quality policies](quality-policy.md)), and runs every agent as a normal `pancode run` in a Git worktree,
so the same safety policy, cost accounting and run evidence apply, and your checkout is never edited. Every flag is
listed in [Commands and modes](commands-and-modes.md); this page explains how to use them and how they decide.

## Quick start

To improve a number, declare a check that prints it as JSON in
`.pancode/verifiers.yaml` ([below](#declare-the-objective-and-the-gates)),
commit it, then run
`pancode research start --check <id> --metric <key> --direction min --max-iterations 3`.
A kept change lands on the branch `pancode/research/<id>`, never on yours.

## When to use which

| You want to | Use |
| --- | --- |
| Make code faster, or move any numeric metric, without breaking an answer | `research start` |
| Know whether a gain is real or measurement noise | `research start` (its A/A check and bootstrap interval), then `research report` |
| Pick a model or connection for a kind of task in your own repository | `arena run`, then `arena vote` and `arena standings` |
| See how two models approach the same bug before trusting either | `arena run --check <id>` |

Neither judges quality with a model. Research decides from your checks and the measurements. The arena records your
vote and never grades a contender.

## Research: a verified hill climb

### Declare the objective and the gates

The objective is one key of the JSON a check prints. Correctness is a separate check that must pass on every candidate.
Commit `.pancode/verifiers.yaml` so that each research worktree contains it:

```yaml
version: 2
checks:
  - id: bench
    description: Wall time of stats.py on 3000 values (min is better)
    kind: command
    command: [python3, bench.py]   # prints {"wall_ms": 12.3}
    cwd: .
    timeoutMs: 60000
    tags: [benchmark]
  - id: correct
    description: stats.py answers match the reference on a holdout input
    kind: numeric-compare
    command: [python3, check.py]
    reference: tests/reference/stats.json
    tolerance: { relative: 1.0e-9 }
    cwd: .
    timeoutMs: 60000
    tags: [correctness]
```

A `perf-budget` check works as an objective too: its `wall_ms` falls back to the measured duration. A `reproduce` check
cannot be an objective, but it can be a gate.

A sweep check (one with `runs: <directory>`, see [Project verifier catalog](tool-usage.md#project-verifier-catalog)) takes one run at a
time, as `verify` does. `--check <sweep>/<run>` optimizes the metric of that run, and `--gate <sweep>/<run>` gates on
it; the run directory is appended to the check's command and is protected like every other file the check names. A
bare sweep id is refused as the objective, with the runs it holds listed, and as a `--gate` it gates on every run
directory present when the campaign opens, each recorded as its own `<sweep>/<run>` gate. Each worktree starts from
`HEAD`, so a run directory that is not committed, or has uncommitted changes, is refused when the campaign opens.

Install what the checks need in the project before the campaign starts, not through the agent. Each candidate is
measured and gated as its commit plus the environment its worktree had before the agent ran, such as installed
dependencies or build output a checkout step leaves. PanCode creates the worktree with no repository hook, so a
`post-checkout` hook does not run there; a smudge filter does. The worktrees sit under `.pancode/worktrees/` inside
the project, so a `node_modules` there resolves from them. That environment is read-only to the agent: a file added,
removed or changed inside it rejects the candidate unmeasured as `protected` ("changed the pre-agent environment").
Anything else the agent leaves untracked or ignored, a fresh install or a check's output included, is removed before
measuring, and the checks recreate their own output.

### Run a campaign

```bash
pancode research start --check bench --metric wall_ms --direction min \
  --max-iterations 5 --gate correct --scope stats.py --max-wall-minutes 30 \
  --goal "make stats.py faster without changing any answer"
```

`--max-iterations` is required. Add `--max-cost-usd` for a spend cap and `--connection` with `--model` to choose the agent's
model; name both or neither. The campaign prints one line per step and ends with a summary:

```text
A/A: inconclusive (too few trials to judge the noise; raise --trials); inconclusive, median delta +5.15%, 95% CI [-14.69%, +21.51%]
  it-0001  ratcheted; improved, median delta -99.43%, 95% CI [-99.58%, -99.37%]; gates correct pass; cost unknown
  it-0002  not-improved; unchanged, median delta -3.28%, 95% CI [-20.43%, +33.28%]; gates correct pass; cost unknown
stopped: max-iterations: ran 2 of 2 iterations
```

The improved code is on the branch `pancode/research/<id>`. Review it and merge it yourself:

```bash
git log --oneline pancode/research/<id>
git diff HEAD pancode/research/<id>
```

### How a change is judged

1. **A/A check.** Before the first iteration, the base is measured against itself with the same number of trials. If
   that already looks like a change, the measurement is too noisy to trust, and the campaign stops unless you pass
   `--allow-noisy`. The A/A line reads `quiet` only when the two medians stay inside `--min-improvement`. A larger
   move whose interval still spans zero reads `inconclusive (too few trials to judge the noise; raise --trials)`, and
   the campaign goes on.
2. **Agent run.** Each iteration runs `pancode run` at the campaign's `--autonomy` (`default` unless you choose
   `yolo`), with dispatch off, in a fresh worktree at the current best commit, and with a `--timeout` of the wall time left. The agent is told the objective, the
   gates, the scope and what earlier iterations tried.
3. **Rules before measuring.** The change is archived without measuring when it:
   - is a no-op;
   - repeats an earlier tree;
   - touches a protected path (the verifier catalog, every file the checks name including the executable, and the
     symlinks on the way to them);
   - changes a file outside `--scope`. Scope globs match dot segments too, so `**` covers `.github/` and `**/*.yml`
     covers `.github/workflows/ci.yml`.
4. **Measurement.** Base and candidate run in interleaved pairs (`--trials`, default 5). The change counts as improved
   only when two conditions hold:
   - the median moves by at least `--min-improvement` (default 5%) in the right direction;
   - a seeded bootstrap 95% interval (2,000 resamples) excludes zero.
5. **Gates.** Every `--gate` check, and a `numeric-compare` objective itself, must pass in the candidate's worktree.
   The objective and every gate, on the base and on the candidate, run as the `verify` tool runs them, under the host
   verification sandbox rooted at their worktree: credentials and secret files are hidden and writes stay in the worktree,
   the scratch roots and package caches. `safety.sandbox: off` runs them bare, as does `auto` on a host with no backend;
   `required` without a backend refuses them.
6. **Ratchet.** A kept change moves `pancode/research/<id>` by compare-and-swap. If that fails because the ref moved, the
   change is archived as `ratchet-lost`. Your checked-out branch is never touched.

### Budgets and stopping

- `--max-iterations`, `--max-wall-minutes` and `--max-cost-usd` are hard stops. The wall deadline also cuts off the
  agent run in flight; a measurement or gate already running finishes within its check's `timeoutMs`, and nothing
  graded after the deadline is kept. One start or resume runs at most 23 hours 55 minutes, then stops so `resume` can
  continue it.
- Spend is summed from each run's cost. **Unknown spend is never counted as zero.** With `--max-cost-usd` and without
  `--allow-unpriced`, one unpriced run stops the campaign as `budget-unenforceable`. Local and gateway models without a
  price are unpriced.
- Ctrl-C, SIGTERM and SIGHUP stop the agent run, journal the stop and remove the worktrees. The exit codes are 130, 143
  and 129.

### Unattended campaigns with contained yolo

`--autonomy yolo` runs each agent as [contained yolo](../architecture/safety-model.md#contained-and-unconfined) inside
its iteration worktree. The OS sandbox, the safety judge and your autonomous caps (`safety.limits.autonomous*`) stay on.
A call that would need you is refused back to the agent instead of waiting, so a campaign never stalls on a prompt
nobody is there to answer. Each refused call is kept in the journal as an open decision, and `research status` and
`research report` list them under "open decisions left for you". A run that its caps or the judge paused is archived as
`agent-failed`. The campaign records its autonomy in `campaign.json`.

Research refuses `--autonomy yolo` with exit 2, before anything opens, when your settings choose unconfined yolo
(`safety.yoloConfinement: unconfined`) and as root outside a container, the same as `pancode run`.

### Read and check a campaign

```bash
pancode research list
pancode research status            # the latest campaign
pancode research report <id>       # regrade every verdict from the raw samples
```

`research report` regrades the A/A check and every measured iteration from the stored samples with the recorded seed. It
exits 1 when any grade disagrees with the journal, so a campaign can be audited after the fact. In a session,
`/research` opens the same campaigns and timelines in a panel.

### Resume a stopped campaign

```bash
pancode research resume <id>
```

`research resume` picks a campaign up where its journal ends: one you stopped, one the wall budget or an error ended, or
one whose process died. The spec and budget stay the same, and the iterations, spend and wall time already used count
against it. The A/A check is not run again; the objective runs once on the best commit and every gate runs there too, so
the output the checks create is known before the next iteration commits. An iteration no run finished is archived as
`interrupted`, and the journal gets a `resumed` event. Resume is refused while another process runs the campaign
(`.pancode/data/research/<id>/run.lock`), when its A/A check called a change, when its budget is already spent, and when
something other than the campaign moved `pancode/research/<id>`.

Research also writes to the [claims ledger](../architecture/evidence-and-memory.md#claims-ledger):
- Judged gates (`numeric-compare`, `reproduce`) append claims.
- Each measured iteration records the agent's hypothesis and prediction.
- The research verdict itself (supported, refuted or inconclusive) comes from the grade and is kept in the journal.

## Arena

`pancode arena run`, `show`, `vote`, `list` and `standings` come from the bundled `extension:arena` pack. Install it with
`pancode hub install extension:arena` and remove it with `pancode hub remove extension:arena`. Its
[README](../../hub/packs/extensions/arena/README.md) covers running a match, voting blind, standings, storage under
`.pancode/data/arena/`, limits and exit codes.

## In the GUI

The Research page browses a project's campaigns with their iteration timeline, regrades one, and starts or stops a
campaign, one per project at a time. See [Graphical application](gui.md#research-page).

## Model campaigns

`pancode campaign run` answers a third question: how does one seeded project, driven the same way, go on each of
several models? It is unrelated to the research campaigns above. It comes from the bundled `extension:campaign` pack.
Install it with `pancode hub install extension:campaign` and remove it with `pancode hub remove extension:campaign`.
Its [README](../../hub/packs/extensions/campaign/README.md) covers the roster and answers files, how each entry runs in
its own copy and home, the report, storage under the `--out` directory, limits and exit codes.

## Where things are stored

| What | Where |
| --- | --- |
| Research campaigns | `.pancode/data/research/<id>/` at the top of the repository: `campaign.json` (the frozen spec, checks with their digest, seed and PanCode version), `journal.jsonl`, `samples/`, `slate.json` and, while a run holds it, `run.lock` |
| Research worktrees | Under `.pancode/worktrees/ext-research/`, removed after grading unless `--keep` |
| Research results | The branch `pancode/research/<id>` |

Campaigns opened by PanCode 0.9.1 and earlier live under `.pancode/research/<id>/` and are not read; moving the
directory to `.pancode/data/research/` makes them readable and resumable again. The full list is in
[Artifact placement](../architecture/artifact-placement.md).

## Limits

- Research optimizes one metric of one check, or of one run of a sweep, at a time and runs one candidate per
  iteration. It does not run candidates in parallel. `research resume` keeps the campaign's budget; it cannot raise it.
- `--autonomy yolo` is contained yolo only. Research never runs unconfined yolo. Each agent run is launched with `PANCODE_YOLO_CONFINEMENT=contained`, so it stays contained even if your settings turn unconfined while the campaign runs. The pin also reaches every `pancode` such a run starts from bash, and setting it to another value does not widen it.
- Started from the bash of a session below yolo (`PANCODE_AUTONOMY_CEILING` is set), `--autonomy yolo` is refused with exit 2: a delegated run never gets more autonomy than its dispatcher.
- The runs an extension starts, arena contenders and model campaign entries among them, do not inherit your whole
  environment. Each gets the safe command variables (`PATH`, `HOME`, `USER`,
  `LANG`, `TMPDIR`, the XDG base dirs), PanCode's own `PANCODE_*`, `LC_*`, `TERM`, `SHELL`, `TZ`, `NODE_OPTIONS`, proxy
  and CA variables, git author and committer names and emails, and the names in `safety.sandboxPassEnv`. From the credentials it
  gets only its own connection's: the connection's `auth.apiKeyEnvVar`, its runtime's default key variable, and that runtime's
  own variables (`CLAUDE_CONFIG_DIR` and the Anthropic selectors for `claude-code`, also every `ANTHROPIC_*` and
  `CLAUDE_CODE_*` for `claude-sdk`; `CODEX_HOME` for `codex-cli`; `OPENCODE_CONFIG*` and the keys its config names for
  `opencode-cli`; `PI_CODING_AGENT_DIR` for `pi-cli`; `COPILOT_*`, `GH_HOST`, `GH_CONFIG_DIR` and the D-Bus address for
  `copilot-sdk`; the Google key, project and credentials file for `google`). It loses
  everything else: other connections' keys, `GITHUB_TOKEN`/`GH_TOKEN`, `SSH_AUTH_SOCK`, cloud logins its runtime does not
  read, `HERDR_*`, `DISPLAY`, `EDITOR`, and toolchain variables such as `VIRTUAL_ENV`. Add a name it needs to
  `safety.sandboxPassEnv`.
- A research measurement is only as good as its check. Run `research report` and look at the A/A line before you trust
  a gain.

## Exit codes

| Command | 0 | 1 | 2 | Signals |
| --- | --- | --- | --- | --- |
| `research start`, `research resume` | A budget cap ended the campaign | An error, a noisy A/A check, unenforceable spend, the 23 hour 55 minute stop, or a refused resume | Usage, unconfined yolo, or the pack not installed | 130 SIGINT, 143 SIGTERM, 129 SIGHUP |
| `research report` | Every regrade agrees with the journal | A regrade disagrees, or the campaign is missing | Usage | |
| `research status`, `research list` | Done | The campaign is missing | Usage | |

Implementation: the `extension:research` pack's [runtime](../../hub/packs/extensions/research/runtime/extension.ts),
with its command line in [cli.ts](../../hub/packs/extensions/research/runtime/cli.ts).
