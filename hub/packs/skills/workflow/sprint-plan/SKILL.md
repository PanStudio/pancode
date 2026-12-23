---
name: sprint-plan
description: Slices an existing plan, PRD, or milestone into an executable sprint of dependency-ordered vertical slices sized for one agent run each, with done-when verification per slice; never fabricates a plan. Not for deciding the approach; use architecture.
license: LicenseRef-PanCode-1.0
allowed-tools: read grep ls find git context code_nav write ask_user artifact
metadata:
  pancode-triggers: "plan an executable sprint; slice this plan; make this plan executable; turn this milestone into a sprint; write dependency-ordered vertical slices"
  pancode-model-size: "any"
  pancode-agents: "architect"
  pancode-registry-id: "panmorphic/pancode"
  pancode-source-url: "https://github.com/panmorphic/pancode/tree/main/hub/packs/skills/workflow/sprint-plan"
  pancode-audit: "pass"
---

# Sprint Plan

Turn an existing plan into ordered slices a coding agent can run one at a
time, with the build green after every slice. The output is a `SPRINT.md`
another agent executes cold, with no conversation context.

```text
/skill sprint-plan [<path to plan>]
```

A plan path in the request (`PLAN.md`, `PRD.md`, `milestones/*/prompt.md`) is
the input; a bare destination ("write it to docs/SPRINT.md") is the output
path. With neither, Step 1 finds the plan and Step 3 writes to the repository
root.

This rarely needs a question. When several plans are plausible and the choice
matters, pick the most recently changed or most specifically named one, state
the choice and the one you set aside, mark it `assumed`, and keep going; never
end on an open question. The steps are the plan; do not open a task board.
Check the toolchain with `find`, `ls` and `read`, not the shell.

## Step 1. Locate the plan

In order: a file the user names, a plan in the conversation, then `PLAN.md`,
`PRD.md` or `milestones/*/prompt.md` in the repository (the `git` tool's
status and log help when recent history decides). Never fabricate the plan.
If none exists, or it is too vague to slice honestly, stop, say so, and
recommend `plan-interview`. Slicing a vague plan hides its gaps; naming them
is the deliverable.

## Step 2. Cut

- **Vertical.** Each slice delivers end-to-end behavior, however thin; no
  "all the types first, all the wiring later".
- **Ordered.** A slice depends only on earlier slices, stated explicitly.
- **One agent run each.** Small enough to hold in context, big enough to
  matter.
- **Green at every cut.** Build, lint and existing tests pass after each
  slice; a slice that leaves the tree broken is two slices cut wrong.
- **Self-contained.** Real paths, real commands, concrete steps.

## Step 3. Write SPRINT.md

Write it with the file tool to `SPRINT.md` at the repository root, or the
path the request named. A worker without a file tool (in PanCode, the
`architect` role) returns the same document through `artifact` with
`kind="plan"`.

```markdown
# Sprint: <name>

## Battle order
1. <slice 1 title>
2. <slice 2 title>  (depends on: 1)

## Slice 1: <title>
**Goal**: <the behavior this delivers>
**Depends on**: <slice numbers, or nothing>
**Files**: <paths touched>
**Steps**:
1. <concrete step with real paths and commands>
**Done when**:
- <observable criterion>
- check: <one plain command that passes only when the slice is done>
**Out of scope**: <what this slice deliberately does not do>
```

"Done when" is the contract. Each runnable criterion goes on its own
`check: <command>` line: in PanCode, a `verifier` worker dispatched with the
slice's done-when runs each such line as a gate. A slice
with no testable done-when is not ready; go back to the plan.

## Step 4. Report back

End with a short reply: the path written, the number of slices and the
battle order in one line. It is the only confirmation the caller gets that
the write happened. In PanCode, offer to put the battle order on the session
board (`tasks` with `action="plan"`) when the user is about to execute it.

## Red flags

- A step that says "and related changes" or "etc.".
- A done-when that restates the goal instead of naming a check.
- A slice that compiles only once a later slice lands.
- Slicing a plan you had to invent.
- Ending the run after the write with no reply.
