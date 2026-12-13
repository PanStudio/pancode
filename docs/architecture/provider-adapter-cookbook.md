# Provider Adapter Cookbook

The [configuration guide](../guide/configuration-and-connections.md) explains how operators use registered runtimes.

This cookbook guides developers through implementing custom model runtimes and inference server integrations within PanCode. It explains the runtime descriptor interfaces, probing protocols, model synthesis, and how to configure reasoning and thinking behaviors.

Source of truth:
- Runtime descriptor types: [src/domains/providers/types/runtime-descriptor.ts](../../src/domains/providers/types/runtime-descriptor.ts)
- Registry loader and descriptor validation: [src/domains/providers/registry.ts](../../src/domains/providers/registry.ts)
- Plugin loading: [src/domains/providers/plugins.ts](../../src/domains/providers/plugins.ts)
- Built-in registry and boot manifest: [src/domains/providers/runtimes/builtins.ts](../../src/domains/providers/runtimes/builtins.ts), [src/core/runtimes/boot-manifest.ts](../../src/core/runtimes/boot-manifest.ts)
- Model profiles: [src/domains/providers/model-profiles.ts](../../src/domains/providers/model-profiles.ts)
- Probe reasoning helpers: [src/domains/providers/probe/reasoning.ts](../../src/domains/providers/probe/reasoning.ts)
- Model capabilities resolver: [src/domains/providers/model-capabilities.ts](../../src/domains/providers/model-capabilities.ts)
- Inference capability flags: [src/domains/providers/types/capability-flags.ts](../../src/domains/providers/types/capability-flags.ts)
- Connection model resolution: [src/domains/providers/runtime-resolution.ts](../../src/domains/providers/runtime-resolution.ts)

---

## 1. Anatomy of a Runtime Descriptor

Every model runtime (e.g., Local Native, Cloud HTTP, Subprocess) implements the `RuntimeDescriptor` interface defined in [runtime-descriptor.ts](../../src/domains/providers/types/runtime-descriptor.ts). The registry rejects a descriptor that lacks a non-empty `id` and `displayName`, a `kind` of `http`, `sdk`, `subprocess` or `acp`, an `apiFamily`, an `auth` from the list below, a `defaultCapabilities` object or a `synthesizeModel` function, and rejects a `probe`, `probeModels`, `complete`, `infill`, `embed` or `rerank` that is present but not a function. An `id` or alias that is already registered is a conflict.

Three descriptor fields carry behavior beyond the template. `tier` contributes a pricing fallback: after explicit connection pricing, a `local-native` runtime is priced `free` (`pricedBy: free` with `freeRule: local-native`, shown as `$0.00 free (local-native)`); a `protocol` runtime does not receive that fallback, as [pricing and cost provenance](../guide/configuration-and-connections.md#pricing-and-cost-provenance) describes. `enforcement` declares what PanCode can guarantee for a worker on a runtime that is not `http`; a non-HTTP runtime that declares nothing is treated as unmediated and refused write-capable work unless the operator sets `trustedUnmediated`. `requiredUrl` (a `label`, an `example` and an optional `detail`) marks a remote service whose URL the operator must supply, so configure offers no localhost default and asks for that URL by name.

Endpoint capacity counts streams per endpoint key ([endpoint-capacity.ts](../../src/domains/providers/endpoint-capacity.ts)). The `litellm` and `openrouter` runtimes are model routers (`isModelRoutedRuntime` in [model-routed-provider.ts](../../src/domains/providers/model-routed-provider.ts)): each model runs on its own backend deployment, so `modelEndpointKey` keys a stream as `<url>#model=<id>` and also counts it under the plain router URL. `recordDiscoveredEndpointSlots` persists per-model upstream slots discovered behind a model router alongside the router key. Dispatch admission and the settings endpoint rows read the router key and see unchanged totals, while background memory and the `title` role on a router with no declared or discovered router capacity admit against their own model's key, so a turn on another model does not mark them busy. Every other runtime, `openai-compat` included, keeps the plain URL as its key, because a generic protocol endpoint is often one local server that answers any model name.

For an in-tree adapter alongside `src/domains/providers/runtimes/local-native/vllm.ts`, use erased engine types. Only `src/engine/**` imports `pi-ai` or `pi-tui`, including type-only imports ([check-boundaries.ts](https://github.com/PanStudio/pancode/blob/main/tests/boundaries/check-boundaries.ts)). The descriptor skeleton is:

```typescript
import type { Api, Model } from "../../../../engine/types.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "../../types/runtime-descriptor.js";
import type { KnowledgeBaseHit } from "../../types/knowledge-base.js";
import type { ConnectionDescriptor } from "../../types/connection-descriptor.js";

export const myCustomRuntime: RuntimeDescriptor = {
	id: "my-custom-service",
	displayName: "My Custom Service Native Client",
	kind: "http", // "http" | "sdk" | "subprocess" | "acp"
	tier: "local-native", // optional: "protocol" | "cloud" | "local-native" | "subscription"
	apiFamily: "openai-responses", // api model mapping class
	auth: "api-key", // "api-key" | "oauth" | "vertex-adc" | "claude-cli" | "none"
	credentialsEnvVar: "CUSTOM_SERVICE_API_KEY",

	defaultCapabilities: {
		chat: true,
		tools: true,
		toolCallFormat: "openai",
		reasoning: false,
		structuredOutputs: "json-schema",
		vision: false,
		audio: false,
		embeddings: false,
		rerank: false,
		fim: false,
		contextWindow: 8192,
		maxTokens: 4096,
	},

	// Optional: probes connection endpoint health and loaded models.
	async probe(connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> {
		// Implementation here (see Section 2)
	},

	// Synthesizes the model client for execution.
	synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
		// Implementation here (see Section 3)
	},
};
```

---

## 2. Probing Mechanisms

Probes discover the current state of a connection's inference server when PanCode starts,
when `/settings` opens, and when `/model` or `pancode connections --probe` refreshes.

### 2.1 Endpoint Probing (`probe`)
The `probe` method passively validates endpoint reachability and collects metadata. It must not submit inference or use a model-specific endpoint that can start a worker. Keep generating qualification explicit:

* **Inputs:** `ConnectionDescriptor` (which holds the connection `url`, optional `auth` metadata, and other connection metadata) and `ProbeContext` (which provides timeout signals, credential-presence keys, and an optional resolved `authToken`). Request paths that resolve OAuth through `providers.auth.resolveForConnection` must pass `{ signal }`; the `pi-ai` type `AuthOperationOptions` keeps cancellation attached while PanCode waits for or mutates its credential store.
* **Return Value:** A `ProbeResult` indicating (among other optional fields such as `latencyMs`, `error`, `authFailed`, `failureKind`, `modelsSource`, `modelLabels`, `modelCreatedAt`, `discoveredCapabilities`, `modelCapabilities`, `capabilityModelId`, `modelContextWindows`, `notes`, `cacheAdvisories`, `chatApiFamily` and `surfaces`):
  * `ok`: True if reachable.
  * `serverVersion`: String identifier of the backend (e.g. `"Ollama/0.1.48"`).
  * `models`: A list of strings representing the currently loaded/selectable models.
  * `modelStates` (optional): Footprint mappings detailing VRAM/RAM loading stats.
  * `modelContextWindows` (optional): Each listed model's window on every context tier, for a runtime whose window depends on the connection's tier. `copilot-sdk` fills it, and the connection model cache keeps it, so a later process reads the window of the connection's own tier from the cached listing.
  * `modelRates` (optional): The connection's own price and limits per listed model, as catalog rows. OpenRouter fills it from `/models/user` for the probing key. The model snapshot records it, and it ranks above the public catalog row for pricing and model synthesis.

### 2.2 Reasoning Probing (`probeReasoning`)
A runtime can supply a `probeReasoning` method, invoked only for explicit reasoning qualification (`connections --probe --reasoning`). The OpenAI-compatible helper sends a short completion with `reasoning_effort: low` and recognizes nonempty `reasoning_content`, `reasoning`, or `reasoning_text` response fields. Observed reasoning is positive evidence; an ordinary answer, error, or timeout is inconclusive (`null`), not proof that reasoning is unsupported.

PanCode caches this result in the providers domain by exact connection and model id for
the current process. Provider reinitialization, configuration reload, and connection
disconnect paths clear the relevant cache rather than persisting it in a
session ledger.

Other optional descriptor members are `probeModels`, `probeServingWindows` (per-model windows from a hosted provider that has no `probe`, supplementary and never marking the connection down), `requestedContextWindow`, `coldContextWindowCap`, `complete`, `infill`, `embed`, `rerank` and `decide` (closed-form typed questions answered as a distribution, used by System One engines). A descriptor may set `hidden: true` to stay resolvable by id while it is left out of `pancode configure --list`, the interactive wizard and the provider listings, because a composite descriptor owns the configure slot or because the runtime is not a conversational connection. A descriptor may also set `aliases` for other ids that resolve to it, and `defaultModel` for a curated chat choice that [chat route detection](../guide/configuration-and-connections.md#chat-route-detection) and configure preselect.

### 2.3 Exact-ID Capability Selection (`probeCapabilitiesForModel`)
`probeCapabilitiesForModel` is the one exact-id selector during capability resolution. When a router connection serves several models, `probeCapabilitiesForModel` matches `probeModelCapabilities` keyed strictly to the requested wire model ID. A router serving multiple models thus answers only from the `/v1/models` row keyed to its own wire model, preventing capability flags or token limits from bleeding across different models on the same connection.

### 2.4 LM Studio as a reference adapter

The built-in `lmstudio` adapter is an example of one canonical descriptor. It declares no aliases,
so registry lookup, listing and persisted configuration all use `lmstudio`. The probe first requires the exact `/lmstudio-greeting` body for
a directly configured connection. It lists keys, loaded instance ids, capabilities, and echoed load
configuration through `GET /api/v1/models` (<https://lmstudio.ai/docs/developer/rest/list>), falls
back to `/api/v0/models` for LM Studio 0.3.x servers, and uses `/v1/models` only when neither native model
shape is available.

Chat synthesis stays on the ordinary `openai-completions` family and joins the connection URL to
`/v1/chat/completions` (<https://lmstudio.ai/docs/developer/openai-compat/chat-completions>). Native
REST is reserved for model management through the documented load and unload operations
(<https://lmstudio.ai/docs/developer/rest/load> and
<https://lmstudio.ai/docs/developer/rest/unload>). This split avoids a second streaming parser while
still exposing runtime-specific residency and capability data.

---

## 3. Model Synthesis

The `synthesizeModel` method acts as the factory that creates the `pi-ai` compatible client interface for model turns.

* **Signature:**
  ```typescript
  synthesizeModel(
      connection: ConnectionDescriptor,
      wireModelId: string,
      kb: KnowledgeBaseHit | null
  ): Model<Api>
  ```
* **Tasks:**
  1. Combine connection, catalog, probe, and capability metadata into a `pi-ai` model descriptor.
  2. Select the API family, endpoint, pricing, token limits, and PanCode runtime metadata required by the streaming adapter.
  3. Leave secrets and request-time authentication to `providers.auth.resolveForConnection` at the call site. A turn uses only the key resolved for its connection: the variable the connection names in `auth.apiKeyEnvVar` first, then the stored key, then the runtime's `credentialsEnvVar`. An OAuth runtime ignores `auth.apiKeyEnvVar` and keeps its login. A connection that project settings point at a URL is refused your stored and environment credentials, unless the URL is loopback and the runtime needs none ([storage.ts](../../src/domains/providers/auth/storage.ts)). Optional FIM support belongs to the descriptor's separate `infill` method rather than to prompt binding in `synthesizeModel`.


### 3.1 Stream Filters and Sentinel Stripping

When a model family requires response parsing or sentinel stripping before the payload reaches the core logic, PanCode applies runtime-agnostic stream filters in the engine stream adapter after model synthesis. For example, when the wire model id names a Gemma 4 checkpoint (`usesGemmaChannelMarkers` in [gemma-channel-filter.ts](../../src/engine/gemma-channel-filter.ts), keyed on the id rather than the catalog family), a channel filter on the OpenAI-compatible and native Ollama streams reclassifies `<|channel>thought` markers from the `text_delta` stream into `thinking_delta` events, dropping orphan channel closers and own-thought labels.

gpt-oss models resolve to the Harmony response parser ([harmony-response.ts](../../src/engine/harmony-response.ts), [harmony-stream.ts](../../src/engine/harmony-stream.ts)) when the profile declares `thinkingFormat: harmony`, the family is `openai-gpt-oss` or the model id contains `gpt-oss`. A vLLM server started without `--reasoning-parser openai_gptoss` or `--tool-call-parser openai`, such as ALCF Sophia, returns the raw chat-template text, so the parser reads `<|start|>…<|channel|>…<|message|>` frames off the completions stream before the sentinel filter runs:

- The `final` channel becomes text, while `analysis`, commentary without a tool recipient and any recipient outside `functions.*` become thinking.
- A frame addressed to `functions.<name>` becomes a tool call, and a tool frame the stream ends without `<|call|>` is flushed as incomplete.
- Recovered thinking replays under `reasoning_content` unless the catalog's `quirks.harmony.recoveredReasoningField` names another field, per runtime if needed; a reasoning field the server streamed keeps its own signature.
- Two deterministic vLLM failures, a `HarmonyError` 500 before any content and a stop that carries neither text nor a tool call, get one engine retry with both calls' usage summed, then a terminal message that the turn-level retry does not repeat.
- On the request side, an assistant tool turn that carries text and reasoning together replays as one analysis block, because the gpt-oss template rejects both on one tool turn. The saved transcript never changes.

`pancode connections --probe --tools` reports how much of the Harmony format the server parsed itself.

### 3.2 OpenAI-compatible sampling and vLLM budgets

Sampling catalog entries keep PanCode's per-mode sampler in `quirks.sampling`, using the typed names
`temperature`, `topP`, `topK`, `minP`, `presencePenalty`, `frequencyPenalty`, and
`repeatPenalty`. The OpenAI-completions engine adapter translates those names once and passes the
result to `pi-ai` through `StreamOptions.samplingParams`, not by patching the final JSON body.
Request-level `samplingParams` win per key, and an
explicit request temperature still wins over the catalog temperature.

For `vllm`, PanCode sets `OpenAICompletionsCompat.thinkingTokenBudgetField` to `thinking_token_budget`
and passes the profile's `behavior.thinking.budgetByLevel` as `thinkingBudgets`. The `pi-ai` adapter
emits the top-level field. llama.cpp and LM Studio do not receive that vLLM-only field. Their remaining payload hooks
are limited to runtime deltas such as `chat_template_kwargs`, prompt-cache flags, LM Studio TTL and
draft-model settings, and the exact reasoning-effort spelling their servers accept.

Local OpenAI-compatible model synthesis also declares
`OpenAICompletionsCompat.supportsFinishReason: false`. `pi-ai` then infers `stop` or `toolUse` at the end
of a complete stream when a local server omits `finish_reason`, instead of turning an otherwise
valid answer into a provider error. Explicit finish reasons remain authoritative when supplied.

For Anthropic, `streamSimple` in `pi-ai` maps the agent's thinking
level onto `thinking.type: "adaptive"` plus `output_config.effort` (read from the model's
`thinkingLevelMap` and `compat.forceAdaptiveThinking`) or onto a bounded `budget_tokens` for
budget-based models. PanCode's request controls in `src/engine/provider-payload.ts` remove thinking
and effort only on forced-tool rounds for Claude models that accept forced choice. Models that
reject forced choice keep thinking and use automatic tool selection. OpenAI Responses and
Codex keep the `pi-ai` default, `reasoning.summary: "auto"`.
A required-tool round on `openai-codex` and OpenAI Responses keeps the full tool list and names the
tool with the Responses function choice, `{ type: "function", name }`, so the round reuses the cached
prefix. On Codex, changing `tool_choice` makes PanCode's WebSocket transport send a full frame rather than a delta. If the provider rejects the named choice before any output, the round is retried once with
`"auto"` over the same full list, and that rejection is remembered per connection and model. A pinned `openai-completions` round first names the tool with
`{ type: "function", function: { name } }` over the full list; when the server refuses that or the reply
ignores it, the round falls back to `"required"` over the narrowed one-tool list, then to `"auto"`. That
refusal is kept per connection, endpoint and model in `tool-choice-routes.json` in the state root for a
week, so later pinned rounds on that route narrow at once ([provider-payload.ts](../../src/engine/provider-payload.ts)).
A text-only `none` is accepted.
[thinking-off-wire.test.ts](https://github.com/PanStudio/pancode/blob/main/tests/extended/thinking-off-wire.test.ts) locks the local LM Studio and
llama.cpp controls used when thinking is off. PanCode tests do not reconstruct the full adaptive or budget payload that `pi-ai` builds for Anthropic.

### 3.3 Thinking controls through LiteLLM

Dedicated memory and compaction roles, and native worker admission, read a cold LiteLLM connection's metadata before they synthesize the model. The read disables reasoning probes and runs no extra inference request, and each selected connection owns its probe state even when two connections share a LiteLLM URL. A model the probe saw absent or loading is not re-probed before a call because the gateway loads it on request. Worker preparation is bounded by the admission deadline and tool cancellation, and a failed preparation cannot launch a late worker ([`worker-model-metadata.ts`](../../src/domains/dispatch/worker-model-metadata.ts), [`background-model-metadata.ts`](../../src/domains/providers/background-model-metadata.ts)). A successful probe that reports an unknown or mixed declaration stays unknown and is not probed repeatedly for a better answer.

A LiteLLM alias is not an upstream runtime identity. PanCode consumes the optional `model_info.runtime` deployment declaration from LiteLLM's `/v1/model/info` only when every deployment of the alias names the same recognized control runtime: `lm-studio` or `llama.cpp`. Missing, unknown, or mixed declarations produce no runtime-specific control hint. The probe-only `thinkingControlRuntime` capability travels through the existing main, background and worker model capability path; `runtimeId`, authentication and the router URL stay LiteLLM. PanCode never infers the declaration from ports or model names. It loads or unloads an upstream model only under the [LM Studio load profile](../guide/configuration-and-connections.md#lm-studio-load-profile) rules, on a route with exactly one deployment that declares `lm-studio`.

The model's profile still determines whether thinking is switchable and which active levels exist. A declared LM Studio route receives `reasoning_effort: "none"` for an effective off choice; a llama.cpp route uses its template switch. LiteLLM's generic OpenAI adapter may silently filter a resolved effort for local model names, so PanCode adds `allowed_openai_params: ["reasoning_effort"]` only when it sends that model and runtime's resolved `reasoning_effort`; unrelated parameters and unknown off mechanisms are not newly allowed. This is a request control and not a change to LiteLLM configuration. See [LiteLLM parameter forwarding](https://docs.litellm.ai/docs/completion/drop_params).

LiteLLM aliases need declared upstream capabilities to select the appropriate thinking control. Heterogeneous or unknown upstream runtimes cannot establish a single request dialect; explicit parameter forwarding remains subject to LiteLLM's configured filtering.

### 3.4 Cache retention and the Codex transport

`synthesizeCatalogBackedModel` in [catalog.ts](../../src/domains/providers/catalog.ts) carries a connection's `cache` block and an optional `mainThreadCacheRetention` into the model's PanCode metadata. A runtime sets `mainThreadCacheRetention: "long"` only when its main turns should ask for the 1-hour Anthropic retention; `anthropic-max`, `anthropic` and `openrouter` do (OpenRouter's reaches only its Messages API routes, `anthropic/*`), and workers and side calls keep the provider default. The resolution order and the hosted keepalive that reuses these lifetimes are in [the model catalog](model-catalog.md#prompt-cache-retention-and-keepalive).

The `openai-codex` runtime sends `originator: pancode` and a `pancode` User-Agent as model headers, and a connection's own `auth.headers` still win. Its WebSocket transport is PanCode's: [responses-websocket.ts](../../src/engine/apis/responses-websocket.ts) carries `pi-ai`'s SSE request over a socket kept per session, sends only the new items after the previous response (including after a `generate: false` warm), and replays the turn's `x-codex-turn-state` in `client_metadata`. A failure before the first frame sends the request over SSE and cools the session's socket for 30 seconds, doubling per failure up to 5 minutes; a provider 401 clears the cooldown. [responses-transport.ts](../../src/engine/apis/responses-transport.ts) records what each call's transport did.

---

## 4. Configuring Reasoning & Thinking Formats

PanCode supports diverse thinking mechanisms. If your model family uses a custom format, map it to one of the following mechanisms in the model's profile, as `behavior.thinking.mechanism` in [`models/profiles.yaml`](../../models/profiles.yaml) or in the operator's `<configDir>/model-profiles.yaml` ([profile rules](../guide/configuration-and-connections.md#model-profiles)). The same block carries `effortByLevel` for `effort-levels`, `budgetByLevel` for `budget-tokens`, a short `guidance` text rendered into the runtime prompt block, and optional `chatTemplateKwargs`.

| Mechanism | Behavior |
| --- | --- |
| `none` | The family does not reason; the effective level is `off` and thinking controls are omitted. |
| `effort-levels` | Named levels map to provider effort values, such as LM Studio `reasoning_effort`. |
| `budget-tokens` | Named levels map to explicit reasoning-token budgets. |
| `on-off` | The runtime exposes a binary thinking switch rather than graduated effort. |
| `always-on` | The model cannot disable reasoning; PanCode reports the effective level as forced and allows extra completion headroom where required. |

Wire formats such as `anthropic-extended`, `qwen-chat-template`, and `deepseek-r1` are values of the `thinkingFormat` capability flag, which a profile declares under `claims.capabilities`. Runtime API families such as `openai-completions` and `ollama-native` (the `ollama` runtime's `apiFamily`, not a runtime id) are separate descriptor fields; neither set is a valid value for `behavior.thinking.mechanism`. Per-mode sampling presets are the one family fact that still lives in the sampling catalog under `quirks.sampling`; a catalog entry's `capabilities` and `quirks.thinking` are not read.

---

## 5. Adding the Adapter to PanCode

Once your runtime adapter descriptor is implemented:

### 5.1 Static Built-in Registration
Import your descriptor and add it to the `BUILTIN_RUNTIMES` array in [src/domains/providers/runtimes/builtins.ts](../../src/domains/providers/runtimes/builtins.ts). `registerBuiltinRuntimes` registers each entry whose id is not already present:
```typescript
import { myCustomRuntime } from "./custom/my-custom-runtime.js";

const BUILTIN_RUNTIMES: ReadonlyArray<RuntimeDescriptor> = [
    // ...
    myCustomRuntime,
];
```

Add a matching row to `BUILTIN_RUNTIME_BOOT_MANIFEST` in [boot-manifest.ts](../../src/core/runtimes/boot-manifest.ts). That data-only projection (`id`, `aliases`, `kind`, `tier`, `auth`, `credentialsEnvVar`, `oauthProviderId`, and `decides` plus `decisionAlias` for a runtime that implements `decide`) lets the first interactive frame classify the saved chat connection without importing every descriptor, and a contract test compares it with the canonical descriptors. A user-facing runtime may add a one-line summary to `SUMMARY_BY_RUNTIME_ID` in [support.ts](../../src/domains/providers/support.ts); without one the wizard shows the descriptor's `displayName`. A runtime whose models PanCode should offer in a stable order sets `knownModels`, and one with a curated chat choice sets `defaultModel`.

### 5.2 Dynamic Plugin Loading
PanCode's `RuntimeRegistry` can load custom runtimes dynamically at startup:
* **Directories:** Place compiled JavaScript files (`.js`) inside the `runtimes/` folder of PanCode's config directory (`~/.config/pancode/runtimes/` by default; `PANCODE_HOME` and `PANCODE_CONFIG_DIR` move it). Each file's default export must be a valid descriptor.
* **Package exports:** Publish an npm package that exports a `pancodeRuntimes` array containing your runtime descriptors, then list the package name under `integrations.providerPackages` in your user settings. An entry must be a bare npm package name or an absolute path under the config `runtimes/` directory; anything else is refused, and a project settings value is ignored. That setting needs a restart.

Before it imports the first plugin file or package, PanCode activates a lazy bridge to `pi-ai`'s compat provider registry, so plugin code can register an API provider. The bridge is never loaded when no plugin file exists and `integrations.providerPackages` is empty. A plugin runtime reads a key only from the variable its descriptor declares in `credentialsEnvVar` or from a connection's `auth.apiKeyEnvVar`; the environment fallback that maps a well-known provider id to its variable applies to built-in runtimes only ([plugin-provider-ids.ts](../../src/domains/providers/plugin-provider-ids.ts)).

Invalid descriptors, import failures and id conflicts are written to stderr as `[providers]` diagnostics and never stop startup. A plugin runtime is not in the boot manifest, and `classifyDefaultConnection` reads only that manifest, so a saved chat connection on a plugin runtime classifies as `ineligible-runtime` at interactive startup.
