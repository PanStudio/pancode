# PanCode · TypeScript Simplify Pack

Less code that does exactly the same thing at the same speed or faster.

## What this pack includes

- **Skill `ts-simplify`** (`skills/ts-simplify/`): the doctrine for
  behavior-preserving simplification of TypeScript and JavaScript. Features,
  public behavior, exact types and speed stay unchanged; dead code, single-use
  abstractions, duplicate helpers, needless indirection, impossible-state
  branches and narrating comments go. It lists the equivalence traps that make
  two forms differ (`||` versus `??`, `await` inside `try`, key order, lazy
  imports turned static), the anti-patterns (rewrites for taste, renaming
  churn, clever one-liners) and a per-step checklist.
- **Agent `ts-simplifier`** (`native/agents/`): a workspace-edit worker that
  binds `ts-simplify`, records a baseline for each check, makes one
  simplification at a time with the check that proves it, and reports the
  candidates it declined because they would change behavior.

## Install and use

```bash
pancode hub install plugin:ts-simplify --project
```

In a session, `/skill ts-simplify <target>` applies the doctrine in the main
agent. For a directory or a branch diff, ask for the `ts-simplifier` agent; the
skill says how to brief it. A project's own instructions outrank the skill.
