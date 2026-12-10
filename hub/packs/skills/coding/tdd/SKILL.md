---
name: tdd
description: Builds a feature or fix test-first, red to green at pre-agreed public seams, one vertical slice at a time. Not for designing benchmark criteria; use experiment-protocol.
license: LicenseRef-PanCode-1.0
allowed-tools: read grep ls bash write edit verify
metadata:
  pancode-triggers: "test-driven development; write the test first; red green; build this test-first; reproduce the bug with a test"
  pancode-model-size: "any"
  pancode-agents: "main coder"
  pancode-registry-id: "PanStudio/pancode"
  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/coding/tdd"
  pancode-audit: "pass"
---

# Test-Driven Development

The red → green loop, run so it produces tests worth keeping. A good test
verifies behavior through a public interface and reads like a
specification: "user can checkout with valid cart" names a capability. The
implementation can change entirely; the test should not.

```text
/skill tdd [--runner <command>] [--file <path>] [--test-file <path>] <feature or bug>
```

- `--runner`: the test command (`node --test`, `npm test`, `pytest`,
  `cargo test`); detected from the project when omitted.
- `--file` and `--test-file`: the implementation and test files to create or
  update.
- The remaining text is the feature or the bug. When it names the seam, that
  is the seam; do not ask again.

The two steps are the plan; do not open a task board.

## Step 1. Agree the seams

A seam is the public boundary you test at, observing behavior without
reaching inside (e.g. exported functions, class methods, or CLI interfaces). Before writing any test:

1. Read the project's instruction file and inspect existing tests/runner configuration (`package.json`, `Makefile`, etc.) so naming, test runner, and test conventions match the host project.
2. Formulate the public seam under test:
   - Target function or module name
   - Input arguments and expected return types
   - Edge case and error behaviors
3. With an operator, confirm the proposed seam before writing code. With
   none, or when the request or the module's exports make the seam plain,
   state it (`Seam agreed: parseDuration(str) -> number | null`) and go to
   Step 2.

No test is written at an unconfirmed or unstated seam. Agreeing seams up front keeps the effort focused on critical public paths rather than internal details.

## Step 2. The loop, one vertical slice at a time

Execute one vertical slice per cycle: exactly one test behavior → minimal implementation → verify.

### Cycle rules
1. **Red**:
   - Write or append **EXACTLY ONE** test case (`test(...)` or `it(...)`) for the thinnest unverified slice of behavior.
   - Double-check expected literal values and arithmetic beforehand to avoid tautological or mathematically flawed assertions.
   - Run the test suite directly via `bash` (e.g. `node --test test/parse-duration.test.js`).
   - Observe it fail for the expected reason (e.g. function not defined, or assertion difference).
   - If the test passes immediately on the first run, the test verified nothing: fix the test before proceeding.
2. **Green**:
   - Write or edit **ONLY** enough implementation code to make that failing test pass.
   - Do not write speculative helpers, future error checks, or unrequested features.
   - Run the test runner again. Confirm that the test now passes.
3. **Repeat**:
   - Move to the next slice of behavior (e.g. next format, edge case, or invalid input), adding one test case at a time.
   - Keep all previously written tests passing (no regressions).

### Running tests

- Run the one test file directly, one plain command per shell call
  (`node --test <test-file>`, `pytest <file>`). No `$(...)`, backticks or
  pipelines around it; in PanCode they can need approval, which ends a
  headless run.
- For the full suite at the end, in PanCode prefer the declared check:
  `verify({})` lists the ids, `verify({check:"test"})` runs one, and its
  receipt is the evidence.
- When the runner cannot execute at all (missing, broken setup, blocked),
  stop and report the exact failure. Never assume a test passed.

### Batching and git
- **No Horizontal Slicing**: Do NOT write a large batch of tests (e.g. 5–10 test cases) upfront before writing any implementation. Writing multiple tests at once breaks the red-green feedback loop and creates compound debugging failures on smaller models.
- **No In-Loop Commits**: Do not run `git commit` or `git add` between cycles. TDD is complete when the suite passes green; repository shipping is handled separately by `ship`.

## Anti-patterns (reject the test, not the code)

- **Horizontal slicing**: Writing a full suite of tests before any implementation exists.
- **Implementation-coupled**: Mocks internal collaborators, tests private functions, or asserts through side channels. Tell: the test breaks on refactoring while behavior is unchanged.
- **Tautological**: The assertion recomputes the expected value the same way the code does (`expect(add(a,b)).toBe(a+b)`), so it passes by construction. Expected values must come from independent literals or specification examples.
- **Mock-everything**: Heavy mocking instead of testing real boundaries. When mocking strategy is in question, consult `references/mocking.md`. For worked examples, consult `references/tests.md`.

## Done when

Every agreed seam has its behaviors covered by tests that were each observed red before green, the full suite passes, and no test trips the anti-patterns above. Output a concise summary naming:
1. Public seams covered.
2. Behaviors verified.
3. Any edge cases or seams deliberately left untested.

## Red flags

- Writing a batch of tests upfront instead of one vertical slice per cycle.
- An implementation written before the test it claims to satisfy.
- A test passing green on its initial run without an observed red failure.
- Changing test assertions to match incorrect code outputs instead of fixing the code.
- Staging or committing git changes during the TDD loop.
