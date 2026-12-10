---
name: experiment-protocol
description: "Pre-registers a performance study, numerical comparison, parameter sweep, or benchmark: thresholds, tolerances, environment pins, and verdict conditions locked into the validation contract before any measurement. Not for diagnosing a stalled bug; use scientific-debugging. Not for open source-based decision research without a new measurement; use deep-research. Not for writing up completed findings into a report or deck; use report-writing."
license: LicenseRef-PanCode-1.0
allowed-tools: read write grep ls find git context code_nav bash run_script
metadata:
  pancode-triggers: "benchmark these implementations; pre-register a performance experiment; run a parameter sweep; define numerical tolerances; reproduce these results; compare solver accuracy"
  pancode-model-size: "any"
  pancode-registry-id: "PanStudio/pancode"
  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/research/experiment-protocol"
  pancode-audit: "pass"
---

# Experiment Protocol

Lock the success criteria before any result exists. Pre-registration that
happens after the first measurement is worthless: it can only ratify what was
already seen. Moving the threshold after seeing results is the exact failure
mode this protocol exists to prevent.

Anti-trigger: if the question is "why is this output wrong", use
scientific-debugging. For open research across sources and trade-offs without
a new measurement, use deep-research; to turn settled findings into a report
or slide deck, use report-writing.

```text
/skill experiment-protocol <what to benchmark, compare, or sweep>
```

With no operator (a headless run; in PanCode, no `ask_user`), an unstated
threshold, tolerance or environment detail gets the most defensible default,
recorded as an assumption in the pre-registration; never stall Phase 0. The
phases are the plan; do not open a task board. Keep each shell call one plain
command: `$(...)` and backticks can need approval, which ends a headless run,
so capture checksums and environment facts with direct calls
(`sha256sum data/mesh.h5`).

## Phase 0: Pre-register

Before any measurement, write the protocol into the repository validation
contract, `.pancode/validation.yaml` at the repo root. A contract that parses
under the version-1 schema raises the harness's repo-derived rigor to high; from
the next turn onward, completion claims in this session must carry validation
evidence or state a limitation. That escalation is the point: the contract arms
the finish gate with the criteria you are about to commit to. A `VALIDATION.md`
is advisory prose and never raises rigor, and a YAML file with unknown fields
fails to parse and raises nothing, so keep to the schema.

When writing the contract, read references/validation-contract.md for the
fields it accepts and a complete example.

The pre-registration must contain:

- **Outcome**: one sentence in `task`, e.g. "the fused kernel reaches at least
  1.8x the baseline throughput on the pinned input at equal accuracy".
- **Thresholds**: minimum (below this is REFUTED), target, stretch.
- **Tolerance semantics per metric**: absolute for near-zero quantities,
  relative elsewhere; a mixed scheme must say which applies where. "1e-6" with
  no stated semantics is not a tolerance.
- **Environment pin**: compiler and flags, modules or package versions, node
  class, scheduler context (partition, exclusivity).
- **Input identity**: paths plus checksums (`sha256sum`).
- **Verdict conditions**: what observation makes the result CONFIRMED, REFUTED,
  or INCONCLUSIVE. Committed now, immutable after the first measurement.

## Phase 1: Baseline

Capture current behavior under the pinned environment before changing
anything. Store raw outputs and timings as artifacts; never edit them. In
PanCode, run each measurement script with `run_script`: it streams both
outputs to `.pancode/runs/<runId>/` and records the script hash, argv,
inputs and outputs, which is the provenance this phase needs. A speedup claim
without a baseline captured under the same pin is a guess.

## Phase 2: Experiment

- One independent variable per run. A run that changes the algorithm and the
  compiler flags answers no question.
- Size repetitions to the noise: shared nodes and networked filesystems need
  more repetitions and a reported variance, not a single lucky run.
- Record scheduler identity (job id, node list) alongside every measurement.

## Phase 3: Analysis

Compare against the pre-registered thresholds only. If the protocol was
deviated from, log the deviation next to the result; do not silently absorb
it. Findings outside the registered outcome are marked exploratory and get
their own pre-registration if pursued.

## Phase 4: Iterate

Keep a dead-ends ledger in the contract's `notes` or beside it: one line per
rejected approach with the reason it was rejected. In PanCode, when the metric
is one number a declared check prints, the `research` extension runs this loop
for you (`pancode research start --check <id> --metric <name> --direction
min|max --max-iterations <N>`): interleaved trials against the best so far, a
bootstrap interval that must exclude zero, and kept changes on their own
branch. Read it before proposing the next approach; re-proposing a ledger entry
wastes a run. Stop when one of the pre-registered stop conditions holds: target
met, budget exhausted, or all candidate strategies rejected.

## Worked Example

Request: "make the halo exchange faster."

The contract in references/validation-contract.md pins the outcome, the
thresholds (minimum 1.2x, target 1.5x, stretch 2.0x), tolerance semantics,
environment, input checksum and verdicts.

Baseline: 20 repetitions on exclusive nodes, mean and variance recorded with
job ids. Experiment: nonblocking exchange only, flags untouched. Result: 1.3x,
accuracy within 1e-12: CONFIRMED at minimum, target not met; ledger gains
"persistent requests: no gain over nonblocking here, latency-bound", and the
next variable (message aggregation) gets its own run.

## Red Flags

- Any measurement taken before the contract file exists.
- A threshold, tolerance, or verdict condition edited after results appeared.
- Wall-clock numbers with no environment pin attached.
- A single-run victory claim on a shared machine.
- A REFUTED result reported as "promising"; refuted plus a ledger entry is a
  successful experiment, say so plainly.
- Deleting or rewriting baseline artifacts.
