## The question

Does a decision model improve the route through a task? Which questions fit, and could a model trained on agent decisions answer them better?

## What is measured so far

These are small samples from earlier builds, not evidence that agents do better. See the [public record](https://github.com/PanStudio/pancode/commits/main/site/content/research/system-one-decisions.md). In PanCode 0.9.13, `routes.decide` stays off by default, explicit `runtime: systemone` connections and capability profiles replace the retired `typesafe-jev` runtime, and steering triage reads `routes.triage`.

::: compare
| Measure | Observation |
| --- | --- |
| Jev file filter | Digests matched purpose queries better than file openings. Behavior recall was lower and precision weak. |
| Judge screen | Screen readings arrived faster than the Haiku verdict on tested injected pages; honest pages were not tested. In runtime admission, the judge's `allow` verdict is checked before parking, while a judge block remains a block. |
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
pancode routes set decide <connection>
pancode systemone status
pancode systemone check <connection> --live
pancode run --route decide=<connection> "<task>"
pancode run --route decide=off "<task>"
pancode telemetry timeline <session-id>
pancode telemetry inspect <session-id> --json
```

Declare a `runtime: systemone` connection with its `systemOne.engines` profile, use `inception` with `mercury-decide`, or point `routes.decide` at a chat route or `main` for label answers. The live check sends one content-free decision and identifies the serving build, not its quality.

Selection applies next start; `--route decide=<target>` or `--systemone <target>` overrides one run. `/usage health` shows engine status and breakers. Inspect dispatched or headless work with `--run <run-id>`.

::: limits Boundaries
Hosted engines receive file digests and heads, snippets of results, web and MCP text, and queued messages. Redaction is best effort. The deterministic rules and judge still decide; the screen can only tighten. A filter miss, especially with `carried.partial`, proves nothing about absence.
:::

## Build on it

Bring your own `POST /v1/systemone` engine or share results through [GitHub Issues](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md). Leave out private material.

::: next
- [System One guide](/docs/guide/system-one.html)
- [Sealed run records](/research/sealed-run-records.html)
- [Containment and rewind](/tutorials/let-it-work-with-containment-and-rewind.html)
:::
