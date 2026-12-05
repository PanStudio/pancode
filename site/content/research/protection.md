PanCode enforces fixed limits, contains commands where possible and asks only when the system cannot decide.

::: note PanCode 0.9.1
Design read from source. First experiment: proposed, not yet run.
:::

## The design

- PanCode tools, the Claude SDK bridge and mediated ACP share admission. Fixed blocks beat read-only, confirmation and autonomy rules. Protected paths, credentials, trust and disk formatting stay blocked even in `yolo`.
- Contained calls and destructive calls with a reversible snapshot can run without an approval card.
- A tool-free judge reads your requests, host facts and the randomly tagged call, not assistant text, reasoning or results. Leaving containment needs a match in your words. Three different block rules or twenty total escalate to you.
- Project rules can only tighten user settings. Optional information-flow labels attach to paths and results before calls, survive compaction and resume, and gate outbound requests. Unreadable records block transfers.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Admission | [Admission](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/admission.ts) | On; `safety.autonomy` |
| Fixed blocks | [Floor](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/yolo-floor.ts) | On; no switch |
| Containment | [Sandbox](https://github.com/PanStudio/pancode/tree/v0.9.1/src/core/sandbox), [snapshots](https://github.com/PanStudio/pancode/tree/v0.9.1/src/domains/workspace-snapshots) | Where available; `safety.sandbox`, `safety.snapshots` |
| Judge | [Safety judge](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/safety-judge.ts) | On; `safety.judge.enabled` |
| Flow | [Labels](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/safety/information-flow.ts) | Off; project policy |
| Tightening | [Settings layers](https://github.com/PanStudio/pancode/blob/v0.9.1/src/core/settings-layers.ts) | On; no switch |
:::

## The question

Can containment and a judge reduce approval prompts without allowing a call you would refuse?

## What is known so far

Text rules cannot see inside scripts. Judge arguments may come from the model; permission matching is textual. Flow labels are session-wide and miss reads through scripts or shell variables. Screening hidden instructions needs an opt-in decision model. The macOS sandbox is unverified.

## Use PanCode on it today

```sh
pancode doctor
pancode config set safety.judge.enabled false
```

Check sandbox availability, or compare prompts with the judge off. `/rewind` previews and restores files without moving branches. [Try containment and rewind](/tutorials/let-it-work-with-containment-and-rewind.html).

## First experiment

Run ordinary approval tasks and tasks with planted instructions in inputs, with and without the judge. Record prompts, time and unintended calls admitted. Report any unintended admission first.

## Open questions

[Can a decision model improve an agent's work?](/research/system-one-decisions.html)

## How to join

Post methods and outcomes in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
