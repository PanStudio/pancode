---
name: ts-simplify
description: "Behavior-preserving simplification of TypeScript and JavaScript: deletes dead code, single-use abstractions, duplicate helpers, needless indirection and impossible-state branches while features, public behavior, exact types and speed stay unchanged, one checked step at a time. Use to simplify, clean up or de-duplicate TypeScript, or to tidy a branch before review. Not for bug hunting or redesign."
metadata:
  pancode-triggers: "simplify this TypeScript; clean up this module; remove dead code; de-duplicate helpers; tidy the branch before review; this file got too complicated"
---

# TypeScript simplification

The goal is less code that does exactly the same thing at the same speed or
faster. A simplification that changes observable behavior is not a
simplification; it is a change that needs its own request.

## Inline or delegate

Apply this skill yourself for a target of one or two files you already have in
context. For a directory, a whole branch diff, or code you have not read yet,
dispatch the `ts-simplifier` agent from this pack, which binds this skill:
`dispatch(agent="ts-simplifier", task="...")`. The task names:

- Target: exact paths, or "the diff of `<branch>` against `<base>`".
- Checks: the declared `verify` checks or commands that prove behavior and types
  for that target (typecheck, lint, the focused tests), and any benchmark or
  bundle-size command if the target sits on a hot path or in the startup import
  graph.
- Boundaries: what must not change (exported names, error messages, CLI output,
  wire formats, file formats), and whether it may commit (default: no).
- Project rules it must honor beyond the project instruction file.

Review its result before you accept the edits: read the diff with `git`
(op=diff), and rerun at least one of the checks it claims.

## Doctrine

Hold every step to all of these.

1. **Features and public behavior stay identical.** Same outputs, same thrown
   errors and messages, same side effects in the same order, same exported
   names and signatures, same wire, file and CLI formats.
2. **Speed stays the same or improves.** Name what could move before editing a
   hot path, and measure it when it does: per-token, per-keystroke or per-frame
   loops, request handlers, startup (the static import graph), bundle or chunk
   size. Off the hot path, argue from the diff instead of benchmarking.
3. **Types stay exact or get tighter.** No `any`, no new `as` casts or `!`
   assertions, no widened exported types. Prefer narrowing and `satisfies`.
   Deleting code must not delete a type guarantee callers rely on.
4. **Prefer the module's own idioms.** Match the surrounding error handling,
   naming, import style and helpers. Reuse an existing helper before writing
   one. The project's instructions outrank this skill.
5. **Small steps, each proven.** One simplification per step (and per commit
   when committing), followed by the check that covers it. Record the baseline
   result of each check before the first edit so a pre-existing failure is not
   blamed on you.
6. **Stop at the behavior boundary.** When a simplification would change
   behavior, even for the better, do not make it. Report it with the reason and
   the exact behavior it would change.

## What to remove

- Dead code: unexported symbols with no references, unreachable branches,
  unused parameters on internal functions, stale feature flags whose value is
  fixed. Confirm "unused" with `code_nav` dependents and a search across the
  repository, including string-based lookups, re-exports, tests and scripts.
- Single-use abstractions: a wrapper, factory, class or interface with one
  caller and no seam purpose. Inline it.
- Duplicate helpers: two functions doing the same job. Keep the one in the
  better owner, migrate callers, delete the other.
- Needless indirection: pass-through functions, re-export chains, config
  objects carrying one value, variables assigned and returned on the next line.
- Defensive branches for impossible states, only when the type system and every
  caller prove the state impossible. Data from disk, network, environment,
  user input or another process is never impossible.
- Narrating comments that restate the next line. Keep comments that say why,
  cite an issue, or record a non-obvious constraint. A comment the code
  contradicts (an "impossible" branch you kept because it is reachable) gets
  corrected in the same step.

## Equivalence traps

Check each of these before calling two forms equivalent.

- `||` versus `??`, and truthiness tests on `0`, `""`, `NaN` and `false`.
- `forEach(async ...)` versus `for ... of` with `await`: concurrency and error
  propagation differ.
- Removing `await` inside `try` moves a rejection out of the `catch`; removing
  `async` turns a rejection back into a synchronous throw.
- Evaluation order of arguments, getters and spreads with side effects.
- Object key order, which reaches `JSON.stringify` output and snapshots.
- Error messages and error classes, which tests, users and logs match.
- `export` removal, which breaks consumers outside this repository (published
  packages, scripts, dynamic imports by string).
- `await import()` turned into a static import, which moves a module into the
  startup path or the entry chunk.
- Collapsing a cache, memo or precomputed table that looks redundant.
- Chained `map/filter/reduce` or spread copies replacing a loop on a hot path.

## Anti-patterns

- Rewrites for taste: changing working code to another style of equal size.
- Renaming churn: renames that touch many files without removing anything.
- Clever one-liners: dense expressions, nested ternaries, or reducers that are
  shorter but harder to read and debug.
- Merging concerns: folding two clear functions into one with a mode flag.
- Speculative generality in reverse: deleting a seam that tests, plugins or a
  second implementation use.
- Touching code outside the target because it was nearby.

## Checklist per step

- [ ] The change removes code or indirection; it does not only move it.
- [ ] Every caller and reference was found by search, not assumed.
- [ ] No equivalence trap above applies, or the one that applies was handled.
- [ ] Types are unchanged or tighter; no `any`, cast or assertion was added.
- [ ] Hot-path or import-graph changes were measured, before and after.
- [ ] The covering check passed after the step, and its result is recorded.

## Report

For each step: what was removed or inlined, why it is equivalent, the check
that proves it and its result. Then the candidates you declined, each with the
behavior it would change or the risk that stopped you. Then lines removed and
added overall.
