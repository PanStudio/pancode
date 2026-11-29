---
version: 5
name: tdd
description: "Test first: one step writes the smallest failing test for the request and the host checks it fails, the next implements until it passes, then run the suite with a bounded fix loop. Registry commands required: test."
steps:
  - kind: agent
    id: test-first
    agent: coder
    scope: worktree
    dependencies: []
    expect: red
  - kind: agent
    id: build
    agent: coder
    scope: worktree
    dependencies: [test-first]
  - kind: loop
    id: suite
    maxAttempts: 3
    dependencies: [build]
    check: {kind: code, command: test, scope: worktree}
    repair: {kind: agent, agent: coder, scope: worktree}
maxWorkers: 1
onFailure: stop
---

{{task}}

This is one chain with several authors. Do only the step you were given.

Test first. Before anyone touches product code, write the smallest test that states what the request asks: one
focused case beside the project's tests. Run it and see it fail for the reason the request gives. Do not change
product code in this step. Say in your summary which test you wrote and how it failed. The host checks that it
failed on your tree.

Build. The test the test-first step wrote is attached through its report and sits in the workspace. Make the
smallest change that makes it pass and does what the request asks, and nothing beside it. Do not edit the test to
fit the code. List as validations only the runs against your final tree.

Suite. Code then runs the repository's registered `test` command and reports its exit code and output
verbatim. It also runs the test files the chain changed through the project's recognized test runner, so the test
you add gates the result. Do not invent another test command.

Repair. When a check fails you receive its findings and the previous attempt's report as input data. Fix
exactly what was reported and nothing else. Never weaken or delete a test to make it pass, and do not widen the
change beyond the repair.
