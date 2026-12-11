## The design

- PanCode tools, the Claude SDK bridge and mediated ACP share admission. Fixed blocks beat read-only, confirmation and autonomy rules. Protected paths, credentials, trust and disk formatting stay blocked even in `yolo`.
- Contained calls and destructive calls with a reversible snapshot can run without an approval card.
- A tool-free judge reads your requests, host facts and the randomly tagged call, not assistant text, reasoning or results. An explicit sandbox escape (`unsandboxed: true`) is not reviewed by the judge and requires operator approval or a matching approved session scope. Three different block rules or twenty total escalate to you.
- Project rules can only tighten user settings. Optional information-flow labels attach to paths and results before calls, survive compaction and resume, and gate outbound requests. Unreadable records block transfers.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Admission | [Admission](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/admission.ts) | On; `safety.autonomy` |
| Fixed blocks | [Floor](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/yolo-floor.ts) | On; no switch |
| Containment | [Sandbox](https://github.com/PanStudio/pancode/tree/main/src/core/sandbox), [snapshots](https://github.com/PanStudio/pancode/tree/main/src/domains/workspace-snapshots) | Where available; `safety.sandbox`, `safety.snapshots` |
| Judge | [Safety judge](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/safety-judge.ts) | On; `safety.judge.enabled` |
| Flow | [Labels](https://github.com/PanStudio/pancode/blob/main/src/domains/safety/information-flow.ts) | Off; project policy |
| Tightening | [Settings layers](https://github.com/PanStudio/pancode/blob/main/src/core/settings-layers.ts) | On; no switch |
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

## Planned evaluation

Planned, not yet run.

We plan to measure approval prompt frequency, turn latency, and unintended call admissions across ordinary coding tasks and prompt-injection cases with and without the safety judge, updating the containment and judge rules where gaps appear.

## Open questions

[Can a decision model improve an agent's work?](/research/system-one-decisions.html)

## Build on it

Use the admission, sandbox, and information-flow modules as a base for custom safety rules, policy verifiers, or containment backends, or share ideas and edge cases in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
