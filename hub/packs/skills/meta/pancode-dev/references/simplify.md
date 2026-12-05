# When the assignment is to remove code

Trace a real caller through the path you want to remove. Preserve its inputs, outputs, failure behavior and ownership, then remove the dead entry points and imports in the same change. A rename is not a reason to keep an alias or migration. A new abstraction needs a second actual caller, not a hypothetical future one.

An async import on the startup path is often a chunk boundary. Before inlining it, inspect `STAGE0_SEAMS` in `tests/boundaries/check-boundaries.ts` and the built import graph. Fewer source lines are not a win if the instant shell now imports the full app. Remove unused exports instead of adding artificial consumers. Show what behavior stayed the same with a real input on the surviving path; do not add a test to pin the deleted implementation.
