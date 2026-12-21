## The design

Read from the PanCode 0.9.13 source tree.

- The compiler orders sections by stability and hashes the installation-wide prefix. Main sessions and native worker runs both pin and split preamble prefixes on Anthropic, Codex, explicit-mode Responses, and Copilot SDK.
- Anthropic request shaping canonicalizes non-whitespace user string messages into single text blocks when caching is enabled, keeping wire shape stable as the rolling cache breakpoint moves.
- Prefix-cache physics telemetry extends beyond main turns to native workers, side calls, and extensions. Request fingerprints identify changes to model, system prompt, thinking, or tool choice; host records can explain compaction or expiry, while some breaks stay unknown.
- Where supported, forced tool rounds name one tool while keeping the cached schema, and OpenAI completions rounds with `response_format` keep identical tools on the first attempt with `toolChoice: "none"`, falling back to stripped tools if rejected. Rejections are remembered per connection and model.
- Subagent forks reuse the parent prefix on content-addressed prompt-cache APIs (`anthropic-messages`, `openai-completions`, `google-generative-ai`, `google-vertex`), while session-keyed Responses APIs and Copilot SDK stay excluded. Sibling forks order shared dynamic context ahead of per-worker assignments.
- Short-TTL cached routes slice long foreground `bash` and `monitor` waits before cache expiry, moving `bash` to the background or returning non-error running snapshots. Keepalive replays the last request with a small output cap during a long tool call only if expected savings exceed its own cost by five cents.
- Live probes outrank profiles for tools, vision, and reasoning. Settings only lower reported capabilities; when no server window is reported, a connection override or qualifying cloud catalog estimate can supply a window before falling back to unknown.
- Model-specific parsers repair misplaced tool calls, and thinking without an answer gets one lower-thinking retry. Diffusion renders refinement frames in the same agent loop; typed decisions use a separate opt-in model.

## Source map

::: compare
| Mechanism | Source | Default / control |
| --- | --- | --- |
| Prefix & worker split | [Compiler](https://github.com/PanStudio/pancode/blob/main/src/domains/prompts/compiler.ts), [diagnostics](https://github.com/PanStudio/pancode/blob/main/src/engine/provider-diagnostics.ts), [worker stream](https://github.com/PanStudio/pancode/blob/main/src/engine/worker-run/stream.ts) | On; no switch |
| Anthropic wire shape | [Anthropic stage](https://github.com/PanStudio/pancode/blob/main/src/engine/apis/anthropic-response.ts) | On when caching is enabled |
| Cache telemetry parity | [Fingerprint](https://github.com/PanStudio/pancode/blob/main/src/engine/request-structure.ts), [telemetry](https://github.com/PanStudio/pancode/blob/main/src/core/cache-telemetry.ts), [physics](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/cache-physics.ts), [call scope](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/call-scope.ts), [read model](https://github.com/PanStudio/pancode/blob/main/src/domains/telemetry/read-model-cache.ts), [worker calls](https://github.com/PanStudio/pancode/blob/main/src/engine/worker-call-telemetry.ts) | On; instrumentation |
| Tool rounds | [Payload](https://github.com/PanStudio/pancode/blob/main/src/engine/provider-payload.ts), [completions](https://github.com/PanStudio/pancode/blob/main/src/engine/apis/openai-completions.ts) | On; no switch |
| Fork prefix reuse | [Contract](https://github.com/PanStudio/pancode/blob/main/src/domains/context/worker/contract.ts), [select](https://github.com/PanStudio/pancode/blob/main/src/domains/context/worker/select.ts), [seed](https://github.com/PanStudio/pancode/blob/main/src/lib/worker-wire/context-seed.ts), [spawn](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/attempt-spawn.ts), [dynamic prompt](https://github.com/PanStudio/pancode/blob/main/src/domains/dispatch/worker-dynamic-prompt.ts) | On for `fork` on content-addressed APIs |
| Wait slicing & keepalive | [Keepalive](https://github.com/PanStudio/pancode/blob/main/src/engine/cache-keepalive.ts), [tool options](https://github.com/PanStudio/pancode/blob/main/src/session-control/chat-loop/tool-options.ts), [background work](https://github.com/PanStudio/pancode/blob/main/src/tools/background-work.ts), [bash](https://github.com/PanStudio/pancode/blob/main/src/tools/bash.ts), [monitor](https://github.com/PanStudio/pancode/blob/main/src/tools/monitor.ts) | Slicing on for short TTL; keepalive `chat.cacheKeepalive` |
| Prewarm | [Prewarm](https://github.com/PanStudio/pancode/blob/main/src/session-control/turn-prewarm.ts) | Off; `chat.prewarm` |
| Capabilities | [Probe](https://github.com/PanStudio/pancode/blob/main/src/domains/providers/capabilities.ts) | On; connection `capabilities` |
:::

## The question

Does request shaping reduce paid fresh input across model lineages, or does the provider cache well enough without it?

## What is known so far

Codex prefix-split and session-affinity behavior comes from one model measured on Nov 11 and Nov 20. Break thresholds are empirical, and prompt wording varies little by lineage. Diffusion shares the same budgets and tools. These are not comparative results.

Cache-preserving subagent forks skip session-keyed Responses APIs and Copilot SDK, and wait slicing applies only to short-TTL caches up to five minutes when `monitor` is permitted. Cache attribution across sessions, workers, and side calls separates known input rewrites from unexplained breaks.

## Use PanCode on it today

```sh
pancode telemetry tokens --session <id> --by-source --json
pancode config set chat.cacheKeepalive false
pancode connections --probe
```

Inspect cached, fresh and output token totals per turn, with `--by-source` estimating prompt-input attribution by source. Repeat with keepalive off. The probe lists reported capabilities. [Choose a model](/tutorials/choose-model-for-your-project.html).

## Open questions

[Can a decision model improve an agent's work?](/research/system-one-decisions.html)

## Build on it

Use the driver source map above to prototype new provider adapters, cache policies, or telemetry hooks on PanCode, or share ideas in a [GitHub issue](https://github.com/PanStudio/pancode/issues). See [Contributing](../../../CONTRIBUTING.md).
