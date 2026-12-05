System One gives PanCode's agent `consult` for typed decisions, adds a screen beside the safety judge and can triage queued messages. The main model still does the work.

::: note PanCode 0.9.0
Opt-in; keys and tools may change. First experiment: proposed, not yet run.
:::

## The question

Does a decision model improve the route through a task? Which questions fit, and could a model trained on agent decisions answer them better?

## What is measured so far

These are small samples from earlier builds, not evidence that agents do better. See the [public record](https://github.com/PanStudio/pancode/commits/main/site/content/research/system-one-decisions.md).

::: compare
| Measure | Observation |
| --- | --- |
| Jev file filter | Digests matched purpose queries better than file openings. Behavior recall was lower and precision weak. |
| Judge screen | Parked tested injected pages before the Haiku verdict. Honest pages were not tested. |
| Steering triage | Relation labels matched on the tested messages. |
| Agent adoption | No tested Haiku session invoked `consult` on its own with Jev bound. |
:::

Haiku, Jev and a self-hosted chat route ran the same non-independent regression queries. A few fresh queries shifted the scores enough to rule out ranking. Chat routes return labels, not probabilities, and never drive the judge screen.

An older design asked questions at fixed turn points. With `jev-1.14.0` and Haiku, it took longer across the measured interval, changed no rounds, fired few hints and changed no acceptances. The design and raw data are gone. That is not a verdict on today's `consult`.

## Why it matters

A slower decision can save a wrong turn; a fast mistake can undo the saving. Track unused reads, rounds, failed commands, cost and accepted results, not just latency. PanCode records outcomes, latency, route and build without decision content.

## Directions to work on

- Test whether prompts or a better tool description lead the agent to consult when useful, and whether forced use helps.
- Test file digests and criteria. Yes-or-no, pick, rate and filter questions abstain when they exceed the engine's declared capacity.
- Bring a server for `POST /v1/systemone`; its capability profile says how to interpret probabilities, not its accuracy. There are no fitted thresholds, inference server or training data. Training would need opt-in collection, redaction and correct labels; it has no timeline.

## Use PanCode on it today

```sh
pancode systemone use jev
pancode systemone status
pancode systemone check jev --live
pancode run --systemone jev "<task>"
pancode run --systemone off "<task>"
pancode telemetry timeline <session-id>
pancode telemetry inspect <session-id> --json
```

Jev needs `TYPESAFE_API_KEY`; use your own declared engine for local control. `memory`, `main` and chat routes return labels. The live check sends one content-free decision and identifies the serving build, not its quality. Selection applies next start; `--systemone` overrides one run. `/usage health` shows status. Inspect dispatched or headless work with `--run <run-id>`.

::: limits Boundaries
Hosted engines receive file digests and heads, snippets of results, web and MCP text, and queued messages. Redaction is best effort. The deterministic rules and judge still decide; the screen can only tighten. A filter miss, especially with `carried.partial`, proves nothing about absence.
:::

## First experiment

Label twelve queries on a known repository, half about purpose and half about behavior. Keep the candidate set within 256 and each match list within 32. Prompt `consult` directly so adoption does not confound the filter:

```sh
pancode run --systemone jev "Call consult with a files filter over src/**. Criterion: <query>. Use limit 32. Report the matches and do nothing else."
```

Score recall and precision separately; record digest versus head, `carried.partial`, language, build and sample size. Next, pair fixed tasks and models with System One on and off, grade accepted outputs mechanically and repeat for uncertainty.

## How to join

Share methods, null results or replications through [GitHub Issues](https://github.com/PanStudio/pancode/issues) or see [Contributing](../../../CONTRIBUTING.md). Leave out private material.

::: next
- [System One guide](/docs/guide/system-one.html)
- [Sealed run records](/research/sealed-run-records.html)
- [Containment and rewind](/tutorials/let-it-work-with-containment-and-rewind.html)
:::
