---
name: tech-spec
description: "Writes a typed call-stack architecture handoff: code-shaped contracts plus execution flows, implementation-ready for another engineer. User-invoked only. Not for weighing approaches or deciding the design; use architecture first."
license: LicenseRef-PanCode-1.0
allowed-tools: read grep find ls git context code_nav write ask_user
metadata:
  pancode-triggers: "write a tech spec; typed call-stack handoff; code-shaped contracts; implementation-ready technical specification; specify execution flows"
  pancode-requires: "skill:tdd"
  pancode-disable-model-invocation: "true"
  pancode-model-size: "large"
  pancode-agents: "main"
  pancode-provisional: "true"
  pancode-registry-id: "PanStudio/pancode"
  pancode-source-url: "https://github.com/PanStudio/pancode/tree/main/hub/packs/skills/planning/tech-spec"
  pancode-audit: "pass"
---

# Tech Spec

A tech spec is a typed call-stack architecture handoff: contracts as
TypeScript pseudocode plus end-to-end execution flows. Prose explains why;
types and call stacks define what changes. Design only: never implement,
and save a file only when the user asks; otherwise return the spec inline.

```text
/skill tech-spec <the change, in a few sentences, or a path to read first>
```

- A doc or file named in the request (a PRD, a decision doc, a module) is
  context to read. A blank invocation goes straight to Path B's first
  question.
- **Inline by default.** Write a file only when the request says so ("save
  it", "write it to `<path>`", "put it in `docs/`"). Otherwise the spec is the
  reply, however long.
- The TDD plan follows the `tdd` skill's slices.

With no operator (a headless run; in PanCode, no `ask_user`), Path B runs every
question as a monologue: the question, your recommendation grounded in the
code and docs read, why, adopted and marked `assumed`. Unknowns become Open
Questions in the spec, never plausible guesses, and no file is written that
was not asked for. The steps are the plan; do not open a task board, and check
what you wrote with `grep`, `read` and `find`.

## Choose the path

- **Path A (convert context to spec)**: the conversation, docs, or codebase
  already describe the change.
- **Path B (interview first)**: not enough problem, constraints, or
  acceptance criteria exist. Say so, then interview one question at a time
  with a recommended answer per question (the plan-interview posture); anything
  answerable by exploring the codebase is explored, not asked. When context
  suffices, run Path A. Never invent requirements to skip the interview.
  With no operator, every question runs as the monologue described above.

## Path A

1. **Load local context.** Inspect existing code and docs for vocabulary,
   module layout, error style, adapters, test conventions. Done when the
   spec introduces no pattern, library, or schema style without checking
   local precedent.
2. **Extract the design problem.** Current state, problem, callers, goals,
   non-goals, constraints, invariants, affected systems, entrypoints,
   risks. Unknowns become open questions, never plausible filler. Done when
   every claimed constraint traces to conversation, code, docs, or an open
   question.
3. **Explore alternatives.** 2-3 designs differing materially in interface
   shape, seam placement, ownership, call stack or module boundaries, not
   just names. Sketch each: domain types, interfaces, failure types, seams,
   entrypoint-to-effect call stack, test strategy, trade-offs. Compare on
   caller burden, module depth, locality of change, seam placement,
   testability through real seams, complexity. Done when the
   recommendation is chosen after the comparison, not before.
4. **Specify the contracts.** For the recommended design, every new,
   changed, or deleted type, signature, interface, error union, adapter,
   DTO, and API gets a concrete sketch, or an explicit reason no new
   contract is needed. Name what each layer may know and what must not
   leak across each seam.
5. **Specify call stacks.** Every affected behavior gets an entrypoint →
   side-effect → response trace with the type/data flow (`raw input →
   parser → domain input → service → adapter → typed result → projection →
   output`), current-vs-proposed when changing behavior, and failure /
   retry / idempotency flow where reachable.
6. **Map files.** Files to add, change, delete; test files; config or
   migration files. Each maps to the contract or call-stack step it owns.
7. **Write the TDD plan.** Vertical red-green slices per the `tdd` skill:
   one failing behavior test, minimal implementation, repeat. Cover happy
   paths, failure paths, parser rejection, invariants, changed seams, or
   state why a path is deliberately untested.

## Spec outline

When drafting the spec, read references/spec-outline.md and use that shape
(omit sections that truly do not apply, but never omit contracts, seams, call
stacks, or the test plan for being hard).

## Done when

The spec follows the outline, every boundary has a typed contract or a
stated reason it needs none, every behavior has a call stack, unknowns are
open questions rather than invented design, nothing was implemented, and
no file was written unless the request asked for one.

## Red flags

Before returning the spec, read references/red-flags.md.
