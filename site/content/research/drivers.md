## The design

- The compiler orders sections by stability and hashes the installation-wide prefix. Anthropic uses a cache breakpoint, Codex an input item, and Responses a breakpoint part.
- When cache reads drop, request fingerprints identify changes to model, system prompt, thinking or tool choice. Host records can explain compaction or expiry; some breaks stay unknown.
- Where supported, forced tool rounds name one tool but keep the cached schema. Rejections are remembered per connection and model.
- Keepalive replays the last request with a small output cap during a long tool call only if expected savings exceed its own cost by five cents.
- Live probes outrank profiles for tools, vision and reasoning. Settings only lower reported capabilities; when no server window is reported, a connection override or qualifying cloud catalog estimate can supply a window before falling back to unknown.
- Model-specific parsers repair misplaced tool calls. Thinking without an answer gets one lower-thinking retry. Diffusion renders refinement frames in the same agent loop; typed decisions use a separate opt-in model.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Prefix | [Compiler](https://github.com/PanStudio/pancode/blob/main/src/domains/prompts/compiler.ts), [diagnostics](https://github.com/PanStudio/pancode/blob/main/src/engine/provider-diagnostics.ts) | On; no switch |
| Attribution | [Fingerprint](https://github.com/PanStudio/pancode/blob/main/src/engine/request-structure.ts), [telemetry](https://github.com/PanStudio/pancode/blob/main/src/core/cache-telemetry.ts) | On; instrumentation |
| Tool rounds | [Payload](https://github.com/PanStudio/pancode/blob/main/src/engine/provider-payload.ts) | On; no switch |
| Keepalive | [Driver](https://github.com/PanStudio/pancode/blob/main/src/engine/cache-keepalive.ts) | On; `chat.cacheKeepalive` |
| Prewarm | [Prewarm](https://github.com/PanStudio/pancode/blob/main/src/session-control/turn-prewarm.ts) | Off; `chat.prewarm` |
| Capabilities | [Probe](https://github.com/PanStudio/pancode/blob/main/src/domains/providers/capabilities.ts) | On; connection `capabilities` |
:::

## The question

Does request shaping reduce paid fresh input across model lineages, or does the provider cache well enough without it?

## What is known so far

Codex prefix-split and session-affinity behavior comes from one model measured on Nov 11 and Nov 20. Break thresholds are empirical. Prompt wording varies little by lineage; diffusion shares the same budgets and tools. These are not comparative results. Cache attribution helps distinguish a known input rewrite from one still unexplained.

## Use PanCode on it today

```sh
pancode telemetry tokens --session <id> --by-source --json
pancode config set chat.cacheKeepalive false
pancode connections --probe
```

Inspect cached, fresh and output token totals per turn, with `--by-source` estimating prompt-input attribution by source. Repeat with keepalive off. The probe lists reported capabilities. [Choose a model](/tutorials/choose-model-for-your-project.html).

## Planned evaluation

Planned, not yet run.

We intend to evaluate long tasks with keepalive on and off across model lineages under fixed repositories and thinking levels, tracking fresh input, cached reads, and cache-break causes. Adding an on/off switch for prefix shaping would also let contributors build and benchmark alternative cache strategies on top of the driver layer.

## Open questions

[Can a decision model improve an agent's work?](/research/system-one-decisions.html)

## Build on it

Use the driver source map above to prototype new provider adapters, cache policies, or telemetry hooks on PanCode, or discuss the planned study in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
