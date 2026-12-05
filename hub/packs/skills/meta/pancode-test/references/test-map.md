# Find the smallest existing check

Start at the diff's consumer, not a suite name. Use `code_nav` for the owner's importers; search existing tests for the observable event, payload or file operation. Read the assertion. If the test would still pass with the fix reverted, it does not prove the fix.

| Need | Use on the 0.9.8 tree |
| --- | --- |
| One existing file | `pnpm run test:file <path>` from the repo root; `pnpm run test:file --test-name-pattern='<case>' <path>` selects a case. Use the path in *this* checkout. |
| A compiled CLI or worker | Build first, then invoke the entry point or run the relevant file. Source-only checks need no build. A commit stamp alone cannot detect uncommitted source edits. |
| Types or import boundaries | `pnpm run typecheck` checks types; `pnpm run lint` includes Biome and the boundaries checked by `scripts/check-hygiene.ts`. Neither proves runtime behavior. |
| A hub package | `hub validate <package-root> --json` on the candidate; inspect the returned components. Check a fresh session's consumer path too. Follow `pancode-dev` for regeneration. |
| GUI API change | Inspect the changed HTTP response; when the exported contract changes, regenerate with `pnpm --filter pancode-gui run openapi` and inspect `apps/pancode-gui/contracts/openapi.json`. A schema or `check:gui` pass is not a browser observation. |

For a requested wider gate, `scripts/ci-tests.mjs` is the suite definition, `package.json` the command list. On 0.9.8:

- `test`: top-level `tests/contracts/` cases, package tests and the report-label check. Core and full both require built CLI and worker entries.
- `test:full`: top-level contracts, extended and smoke files; not the GUI suite. Its precheck builds missing `dist/` or refuses a mismatched commit. Do not use it to avoid selecting a check.
- `test:gui`: top-level GUI test files, not the real-browser scenarios. `test:package` selects the install, native-call timing, instant-shell graph and read-only doctor checks; use it for package qualification, not ordinary edits.
- `ci`: release qualification for the current machine. It is neither necessary for every fix nor evidence on another operating system. For release work use `scripts/release/README.md`.
