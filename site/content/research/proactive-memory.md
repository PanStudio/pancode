## Trace a reminder

Open `/memory` and choose a repository lesson about a command that failed. For example, the tests might need a build first. A task note stays in its session unless you or PanCode approve it for later use.

For PanCode 0.9.14 to [approve a fix automatically](../../../src/domains/memory/guardian-gate.ts), two other sessions must each reproduce the failure and the fix. A contradiction or a note backed only by a file quote needs your review.

For a command reminder, `delivered` means PanCode sent the advice. `held` means the exact command later succeeded. Panos might have chosen it anyway.

## Try the task without the reminder

In `settings.yaml`, change `context.memory.surfaces.delivery` from `decision` to `off` to stop [automatic reminders](/docs/guide/proactive-memory.html). Repeat the task from the same commit in a fresh session, then restore your setting. Panos can still request a lesson with `memory_recall`.

Check whether Panos repeats the failed command before building. If other lessons changed too, you can't attribute a difference to this reminder alone.

[Report a lesson](https://github.com/panmorphic/pancode/issues) that arrived too late, or [contribute a test](../../../CONTRIBUTING.md) for when PanCode should withhold it.
