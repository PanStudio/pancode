PanCode's drivers keep stable instructions and tool schemas reusable across requests. They express that cache boundary in each provider's request format.

::: note PanCode 0.9.1
Design read from source. First experiment: proposed, not yet run.
:::

## The design

- The compiler orders sections by stability and hashes the installation-wide prefix. Anthropic uses a cache breakpoint, Codex an input item, and Responses a breakpoint part.
- When cache reads drop, request fingerprints identify changes to model, system prompt, thinking or tool choice. Host records can explain compaction or expiry; some breaks stay unknown.
- Where supported, forced tool rounds name one tool but keep the cached schema. Rejections are remembered per connection and model.
- Keepalive sends a small request during a long tool call only if expected savings exceed its own cost by five cents.
- Live probes outrank profiles for tools, vision and reasoning. Settings only lower reported capabilities; an unreported window stays unknown.
- Model-specific parsers repair misplaced tool calls. Thinking without an answer gets one lower-thinking retry. Diffusion renders refinement frames in the same agent loop; typed decisions use a separate opt-in model.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Prefix | [Compiler](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/prompts/compiler.ts), [diagnostics](https://github.com/PanStudio/pancode/blob/v0.9.1/src/engine/provider-diagnostics.ts) | On; no switch |
| Attribution | [Fingerprint](https://github.com/PanStudio/pancode/blob/v0.9.1/src/engine/request-structure.ts), [telemetry](https://github.com/PanStudio/pancode/blob/v0.9.1/src/core/cache-telemetry.ts) | On; instrumentation |
| Tool rounds | [Payload](https://github.com/PanStudio/pancode/blob/v0.9.1/src/engine/provider-payload.ts) | On; no switch |
| Keepalive | [Driver](https://github.com/PanStudio/pancode/blob/v0.9.1/src/engine/cache-keepalive.ts) | On; `chat.cacheKeepalive` |
| Prewarm | [Prewarm](https://github.com/PanStudio/pancode/blob/v0.9.1/src/session-control/turn-prewarm.ts) | Off; `chat.prewarm` |
| Capabilities | [Probe](https://github.com/PanStudio/pancode/blob/v0.9.1/src/domains/providers/capabilities.ts) | On; connection `capabilities` |
:::

## The question

Does request shaping reduce paid fresh input across model lineages, or does the provider cache well enough without it?

## What is known so far

Codex behavior comes from one model on one date. Break thresholds are empirical. Prompt wording varies little by lineage; diffusion shares the same budgets and tools. These are not comparative results. Cache attribution helps distinguish a known input rewrite from one still unexplained.

## Use PanCode on it today

```sh
pancode telemetry tokens --session <id> --by-source --json
pancode config set chat.cacheKeepalive false
pancode connections --probe
```

Inspect cached, fresh and output tokens by source. Repeat with keepalive off. The probe lists reported capabilities. [Choose a model](/tutorials/choose-model-for-your-project.html).

## First experiment

Run the same long task with keepalive on and off, three times per model lineage. Fix the repository and thinking level. Compare fresh and cached input after slow tools and record cache-break causes. Only prewarm and keepalive have controls for a baseline today.

## Open questions

[Can a decision model improve an agent's work?](/research/system-one-decisions.html)

## How to join

Share methods and any outcome in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
