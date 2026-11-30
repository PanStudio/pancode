# Simplifying PanCode code

For a cleanup or simplification task, install `plugin:ts-simplify` and follow
its `ts-simplify` skill, or dispatch its `ts-simplifier` agent. In this
repository the skill's checks are concrete:

- No compatibility code exists to preserve: a removed name loses every use and
  its old spelling in the same commit.
- `pnpm run lint` runs the boundary checker. Inlining across domains must keep
  the hard invariants, and inlining a domain's `index.ts` export into a caller
  must not reach into another domain's internals.
- An `await import()` or a lazy getter on the startup path is deliberate. Turning
  it static can break the Stage 0 chunk budget, which only
  `tests/extended/instant-shell-import-graph.test.ts` after a full build
  catches.
- Export hygiene already flags an `export function` named in one file; drop the
  keyword rather than adding a caller.
- Colors stay behind `src/interactive/theme/tokens.ts`; folding a token into a
  literal fails `theme-discipline`.
- Error and notice strings reach tests, the GUI contract and the docs; changing
  one is a behavior change.
