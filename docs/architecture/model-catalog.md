# Model Catalog, Runtime Refresh, and Field Notes

The [configuration guide](../guide/configuration-and-connections.md) explains model and connection selection.

PanCode combines inventory and metadata from these sources; their roles and precedence differ:

1. **Configured connections** in `settings.yaml` (`connections[]`, `defaultModel`, and optional `wireModels`).
2. **Live runtime probes** (`probe()` / `probeModels()`), which discover models that appeared after PanCode started.
3. **Model profiles** from [`models/profiles.yaml`](../../models/profiles.yaml) and the operator's `<configDir>/model-profiles.yaml`. A profile supplies a model's capability flags, declared context and output maxima, thinking mechanism and recommended output budget. Loading and validation are in [`model-profiles.ts`](../../src/domains/providers/model-profiles.ts), and the match and precedence rules are in [model profiles](../guide/configuration-and-connections.md#model-profiles).
4. **The sampling fallback**, a substring match over the packaged profiles and then the operator's `model-catalog.d` overlays ([`profile-knowledge.ts`](../../src/domains/providers/profile-knowledge.ts), [`catalog-overlays.ts`](../../src/domains/providers/catalog-overlays.ts)). It supplies per-mode sampling presets, serving notes and the family id, nothing else.
5. **The `pi-ai` model catalog**, which supplies cloud model rows, their context windows (as labeled estimates) and their rate estimates.

A connection's cost is not a catalog fact. Pricing is declared per connection and is never per model; see [pricing and cost provenance](../guide/configuration-and-connections.md#pricing-and-cost-provenance) for the resolution order that falls back to a catalog estimate. PanCode's own rows for `inception/mercury-3` and `inception/mercury-decide` in [catalog.ts](../../src/domains/providers/catalog.ts) are read before the `pi-ai` catalog.

## Runtime refresh controls

- `/settings` probes every connection when it opens; a connection row's probe action re-probes that connection.
- `/model`: opening it refreshes all connections, `r` refreshes the selected row's connection, and `R` refreshes all connections. Each refresh also rereads `models/profiles.yaml`, the user profile override and the catalog overlays.
- `/model <pattern>` probes all connections before it resolves the pattern, and resolves against the cached catalog with a warning when the refresh fails.
- `pancode models`: probes live connections by default before printing the CLI model list. Use `--offline` to skip live probing.

### Candidate labels

Each model row carries one source label ([`model-discovery.ts`](../../src/domains/providers/model-discovery.ts)):

| Label | Meaning |
| --- | --- |
| `live` | The connection answered with a confirmed live catalog (including an authoritative empty `[]`). Once it has, that catalog is exclusive for automatic selection and models the runtime no longer reports are excluded. Rows carry load-state metadata when the runtime exposes it. |
| `configured` | A `wireModels` entry. It is used for selectable inventory only when no confirmed live catalog or fresh cached snapshot is available (unavailable or unreadable listing); a confirmed live or cached listing (including zero models) takes precedence. |
| `default` | The connection's `defaultModel` when it appears in no other list. |
| `cache` | A model from the last confirmed live probe snapshot of the same connection identity (within the 24-hour TTL), used exclusively when a fresh live listing is unavailable or unreadable, including a confirmed zero-model snapshot. A cached row never claims that an instance is loaded. |
| `catalog` | A model id from the runtime's catalog or known-model list, used when no live list, cached list or configured list exists. |

A runtime model label is separate metadata: the stable slug remains the wire identity, while `pancode models` and connection status may show the human label beside it, and a cached label never replaces a live slug. A transient probe failure keeps the last good rows marked as cached and reports the connection as down or unavailable with the probe error as the reason. Catalog and profile files are read when the provider domain is built and again at each `/model` refresh, so a profile or overlay edit reaches a running session at the next refresh. The packaged `models/profiles.yaml` is parsed once at build time: the build records each parse in `dist/assets/preparsed-yaml.json` keyed by the sha256 of the exact text, and a load whose text matches a recorded digest takes the recorded value instead of running the YAML parser ([packaged-yaml.ts](../../src/core/packaged-yaml.ts)). An edited packaged file, a missing asset or a source checkout that never built one parses at runtime, and the user profile file and every catalog overlay always parse at runtime.

`pancode models` prints the thinking levels each route offers in a `thinking` column, and `--json` carries them as `thinkingLevels`: the levels the resolved route supports, read from its orchestrator resolution or, when that does not resolve, its dispatch resolution ([models.ts](../../src/cli/models.ts)).

Worker dispatch canonicalizes a requested model id against the confirmed live or fresh cached listing when one exists (a confirmed zero-model listing yields no expansion candidates), and falls back to configured ids only when no listing is available or readable. A unique case-insensitive match, or a unique id that extends the request after `-`, `:`, `.` or `/`, replaces the requested spelling before the worker spec is written, so the run settles under the canonical id.

`probeCapabilitiesForModel` is the one exact-id selector. When a router serves several models, capability resolution reads probe data only from the `/v1/models` row keyed to its own exact wire model id.

## Live provider lists and labeled fallbacks

`resolveSupportedWireModels` in [configure-connection.ts](../../src/cli/configure-connection.ts) uses a successful live provider list in place of the static catalog. A runtime lists models live when it is an HTTP, SDK or ACP runtime with `probe` or `probeModels` ([model-discovery.ts](../../src/domains/providers/model-discovery.ts) `runtimeListsModelsLive`). Configure refuses or saves the model on this answer, so it asks the runtime fresh even when the runtime keeps its own cached listing, and `recordProbedModelSnapshot` in [connection-model-cache.ts](../../src/domains/providers/connection-model-cache.ts) writes the connection's snapshot with the labels, capabilities and context windows the probe listed. The `could not verify model` warning appears only when no list exists after the probe. When the provider does not answer, the picker uses a cached snapshot or the catalog, and `inventoryNote` says which, in the form `provider catalog, not verified live: <reason>`, `cached list, not verified live: <reason>` or `configured list, not verified live`. A runtime that cannot list live carries the form `<list>; <runtime> does not list its models live`. Among the built-in HTTP runtimes those are `anthropic`, `deepseek`, `groq`, `mistral`, `openai` and `openai-codex`. An operator can still enter the wire id the provider documents when no list is available.

A catalog-ordered list recommends nothing. `preferredModelFor` returns `undefined` when the active inventory has no selectable chat models (whether from a confirmed zero-model listing or an unavailable/unreadable listing with no fallback); otherwise it returns the runtime's curated `defaultModel` only when the active inventory contains it, and else the first listed model. For a runtime whose models come only from the `pi-ai` catalog it returns nothing without a curated default, because that order is alphabetical accident. Gemini's catalog is ordered by key, for example.

## Capability records and serving provenance

A run's sealed `run.settled` record carries its connection, runtime, wire model and usage, and its route decision names the thinking level. Profiles describe what a model is; live probes and server configuration establish what a deployment serves. A profile cannot set `contextWindow`, `maxTokens`, `reasoningLevels`, `thinkingControlRuntime` or `parallelSlots`, and its `claims.modelMaxContext` is never a serving window. A shared KV pool is not an independent full context allocation for each slot.

Precedence among a live report, a connection's `capabilities`, a profile and the runtime default is the table in [model profiles](../guide/configuration-and-connections.md#model-profiles). A live yes or no decides `tools`, `vision` and `reasoning`; a live limit is the ceiling for the serving window and output cap; every other flag is descriptive, so the profile outranks the server's flag list and a connection's `capabilities` outranks the profile. The effective serving window comes from live probe data, an explicit connection override, or for a cloud route with no window endpoint the `pi-ai` catalog estimate. A runtime descriptor's own context number is a placeholder that resolution never promotes to a serving limit, so an unreported window stays unknown. An OpenAI-compatible listing row (openai-compat, vLLM, SGLang, llama.cpp) gives the serving window from `context_window`, `n_ctx`, vLLM and SGLang's `max_model_len` or a bare `context_length`, then llama.cpp's `meta.n_ctx`; `max_context_length` and `max_context_window` are only the model maximum.

The sampling catalog contributes to a model only through two paths. A profile hit uses the profile's own `recommendations.sampling`, and a profile without one takes its presets from the catalog entry whose `family` equals the profile `id`. A model with no profile keeps its catalog entry's non-thinking quirks, but the entry's `capabilities` and thinking block are dropped. A catalog entry's capability flags, windows and thinking mechanism therefore have no effect.

When authoring a profile or field note, identify the exact model, artifact, quantization, runtime, hardware, and serving configuration. State the context and output limits used, relevant tool/reasoning/vision capabilities, required quirks, and known failures. These details qualify the scope of each observation. Serving calibration such as KV cache recommendations stays free-form provenance in a profile's `provenance` and `recommendations` blocks.

## Model tier

Every resolved route carries a tier, `small`, `standard` or `frontier`, that hooks, extension hook events and prompt templates read to decide how much scaffolding to give the model; nothing in the system prompt reads it, so the tier never changes a cached prefix. The operator's `models.<id>.tier` setting, keyed by wire model id, decides the tier for that model on every connection. Without it `defaultModelTier` in [model-tier.ts](../../src/core/model-tier.ts) applies these rules in order, and the first that fires decides:

1. A known context window under 32,768 tokens is `small`.
2. A parameter count in the id (`8b`, `70b`, the total of `74b-a9b`) decides next: under 20B is `small`, 20B and up is `standard`. A size hint never makes a model `frontier`.
3. A cloud or subscription model in the `pi-ai` catalog with a window of at least 128,000 tokens is `frontier`, unless its id names a reduced variant (`mini`, `nano`, `haiku`, `lite`, `small`, `tiny`), which stays `standard`.
4. Everything else is `standard`.

## Sampling quirks

A profile carries its sampling presets under `recommendations.sampling` and a catalog overlay entry under `quirks.sampling`; both reach the engine as `quirks.sampling` ([`profile-knowledge.ts`](../../src/domains/providers/profile-knowledge.ts)). The thinking mechanism and budgets live under the profile's `behavior.thinking`.

PanCode sends `quirks.sampling.thinking` on every request whose turn reasons and `quirks.sampling.instruct` on every other one, on OpenAI-compatible, LiteLLM and native Ollama runtimes. A family with only `instruct` sends it in both modes. A server's sampler preset applies only to a request that carries no sampler, so it is the fallback for other clients and never the setting for a PanCode turn. The sampler travels as `temperature` plus top-level body fields: `top_p`, `top_k`, `min_p`, `presence_penalty`, `frequency_penalty` and `repeat_penalty`, which is spelled `repetition_penalty` for `vllm` and `sglang`. A request-level `samplingParams` key wins per key. The one-run flags (`--temperature`, `--top-p`, `--top-k`, `--min-p`) override both presets. The packaged Qwen3.8-27B and Qwen3.5-4B entries carry separate thinking and instruct presets from their upstream cards. Finetune-specific presets belong in a local catalog overlay; PanCode does not infer a base model's sampler for an unrecognized finetune.

Packaged entries in [`models/profiles.yaml`](../../models/profiles.yaml) describe curated model families. LM Studio (`lmstudio`) routing and capability reporting use the HTTP adapter.

## Local catalog overlays

Use a catalog overlay when a local endpoint needs a sampling preset for a model that the packaged profiles do not carry, or to replace a packaged preset. An overlay cannot change capabilities or thinking behavior. For those, use the profile override file described in [user override file](../guide/configuration-and-connections.md#user-override-file).

Overlay roots are loaded in this order, with later roots winning equally specific `matchPatterns`:

1. Packaged profiles: [`models/profiles.yaml`](../../models/profiles.yaml) in file order, each matched by its `exactIds` and `familyPrefixes`.
2. User overlay: `$PANCODE_CONFIG_DIR/model-catalog.d` or the platform config equivalent.
3. Project overlay: `.pancode/model-catalog.d` under the current working directory.
4. Extra overlay roots from `PANCODE_MODEL_CATALOG_DIRS`, separated by the platform path delimiter.

Matching is a case-insensitive substring test of each `matchPatterns` entry against the model id. The longest matching pattern wins across all roots, so a broad project overlay such as `qwen` will not replace a more specific packaged entry such as `qwen3.8-27b`; an equal-length match replaces it. Files are read in name order. Missing overlay directories are ignored, so operators can create them only when needed.

Overlay files are YAML lists of catalog entries. `family`, `matchPatterns` and a `capabilities` map are required. The `capabilities` content is not read for model facts, so an empty map is enough:

```yaml
- family: qwen3.8-27b
  matchPatterns:
    - qwen3.8-27b
    - qwen3_8-27b
    - qwen3-8-27b
  capabilities: {}
  quirks:
    sampling:
      thinking:
        temperature: 1.0
        topP: 0.95
        topK: 20
        minP: 0.0
        presencePenalty: 0.0
        repeatPenalty: 1.0
      instruct:
        temperature: 0.7
        topP: 0.8
        topK: 20
        minP: 0.0
        presencePenalty: 1.5
        repeatPenalty: 1.0
```

A `family` equal to a profile `id` supplies that profile's sampling. A `family` that matches no profile supplies sampling for models the profiles do not cover. The sampling keys are `temperature`, `topP`, `topK`, `minP`, `presencePenalty`, `frequencyPenalty` and `repeatPenalty`; the catalog accepts `repetitionPenalty` as a spelling of the last.

Use `settings.yaml` `wireModels` for connection inventory. Use `<configDir>/model-profiles.yaml` for per-model facts and thinking behavior. Promote a profile into the packaged `models/profiles.yaml` only after the model behavior is verified and useful beyond one operator's connection.

## Field note template

Use this shape when testing a subscription model, homelab GPU server, research-lab allocation, or new local runtime:

```md
## <model family or exact model> on <runtime>

- Date:
- Operator / lab:
- Runtime / connection:
- Provider / endpoint:
- Hardware:
- Model id / artifact:
- Quantization / precision:
- Context / max output tested:
- Auth / subscription tier:

### Serving config
- Command or UI settings:
- GPU layers / tensor parallel / KV cache:
- Sampler defaults:

### Smoke tests
- Tool calling:
- Reasoning control:
- Long-context behavior:
- Vision / embeddings / rerank / FIM:
- Latency / throughput notes:

### Outcome
- Status: candidate | verified | limited | avoid
- Recommended PanCode runtime:
- Required profile fields:
- Known failures:
- Additional configurations to evaluate:
```

## Reasoning Controls and Thinking Replay Semantics

PanCode evaluates thinking mechanisms per model and manages live reasoning streams. The mechanism for a model is the `behavior.thinking.mechanism` of its profile, one of `none`, `effort-levels`, `budget-tokens`, `on-off` or `always-on`; [the provider adapter cookbook](provider-adapter-cookbook.md) defines each. Thinking levels travel as an optional `:thinking` suffix on targets in the scoped `routes` table (`main`, side roles, or agent routes, defaulting to `off` when omitted); an explicit roster member, command option, or in-session selection can override the route's level.

- **Ollama (`ollama`, native API):** Ollama uses native `think` request controls and the response's `message.thinking` field. Reasoning increments stream through the native thinking channel.
- **LM Studio (`lmstudio`):** Chat uses the OpenAI-compatible `/v1/chat/completions` surface, including its `reasoning` stream field. PanCode controls thinking only with `reasoning_effort` and never sends `chat_template_kwargs` to LM Studio. See <https://lmstudio.ai/docs/developer/openai-compat/chat-completions>.
- **LiteLLM (`litellm`):** This is a model router runtime, not an `openai-compat` alias. Authenticated `/v1/models` controls selectable aliases; `/v1/model/info` (or `/model/info`) enriches exact matches. Restricted detail or public liveness access does not invalidate a successful listing. An explicitly empty listing stays empty, and detail-only aliases are unverified hints. PanCode records the physical deployment reported by `x-litellm-*` response headers. A deterministic LiteLLM configuration should publish one `node/model` name per deployment; genuine multi-deployment aliases expose only the capabilities guaranteed by every route and use the smallest unanimously published context and output limits. Defaults stay conservative when metadata is absent: tools, vision, reasoning, and structured output are not inferred. Explicitly advertised schema support uses standard `json_schema` on the wire. LiteLLM requests use no hidden OpenAI SDK retries. Stable session ids, request tags, optional request-level timeouts, and observed server retry and fallback headers remain supported. Without an `lmstudio.load` profile, residency is observe-only because LiteLLM owns loading and eviction behind the route; with one, the rules in [LM Studio load profile](../guide/configuration-and-connections.md#lm-studio-load-profile) apply to a route that declares a single LM Studio deployment.
- **Residency behind LiteLLM and side-route chain walking:** For an alias whose deployments all declare one `lm-studio` upstream, the probe reads that LM Studio server's model states once per server, within the probe's timeout and never with the gateway's credential, and records each alias as resident, loading or absent; an upstream that does not answer leaves its aliases without a state ([litellm.ts](../../src/domains/providers/runtimes/protocol/litellm.ts)). Side roles resolve through `resolveSideRoute` ([cold-route.ts](../../src/domains/providers/cold-route.ts)): PanCode sends to a model a probe saw absent or loading so the gateway can load it on request, and skips runtimes a role cannot use (for example, `vision` requires a `llamacpp` connection because the image sidecar speaks llama.cpp's multimodal endpoint). When a residency guard answers 409 `model_not_resident:` or 503 `residency_unknown`, a gateway rejects an unknown model (`isColdRouteFailure`), or a target fails with a route failure (`isRouteFailure`), `walkSideRouteChain` walks the next usable target in the role's chain (or the implicit `main` fallback for waited-on roles `judge` and `compaction`) and announces one `route-fallback` notice. When no target remains, a cold role stops loudly on that slot (`route-stopped`) until a residency probe reports the model resident, then resumes with one `route-resumed` notice. `/routes` and `pancode routes` print each role's live state (`resident`, `cold`, `cooling`, `quota`, or `unavailable`).
- **OpenAI Completions (`openai-completions`):** The OpenAI-compatible completions provider preserves thinking blocks within assistant messages. Where thinking is enabled and the provider supports thinking signatures (`reasoning_content`, `reasoning`, `reasoning_text`), it preserves thinking blocks across turns.
- **Anthropic (`anthropic`, `anthropic-max`):** `pi-ai`'s `streamSimple` assembles the thinking request. PanCode removes thinking and effort only on forced-tool rounds for Claude models that accept forced choice.
- **Reasoning-never models (`thinking.mechanism: none`):** PanCode sends no thinking fields or parameters, replays no thinking blocks, surfaces no thinking events to the TUI, and does not preserve or log reasoning token usage in metrics.

### Output token limit interruption during reasoning and thinking replay

When an LLM response is interrupted because it hits an output token limit during reasoning (`stopReason: "length"`), PanCode applies a bounded request repair rather than universal across-the-board replay ([openai-completions.ts](../../src/engine/apis/openai-completions.ts) `preserveInterruptedReasoning`):

1. **Activation conditions**:
   - Thinking is active and `requiresThinkingAsText` is not configured.
   - The assistant turn stopped due to length (`stopReason === "length"`).
   - Provider, API, and model all match the previous turn.
   - All content blocks are nonempty, non-redacted thinking blocks.
   - Thinking signatures are raw `reasoning`, `reasoning_content`, or `reasoning_text`.

2. **Replay and wire propagation**:
   - The adapter appends a request-local visible interruption notice to prevent upstream `pi-ai` from dropping a reasoning-only assistant turn.
   - In the next request, the retained trace is replayed on the wire under the block's signature field (for example `reasoning_content`).
   - The request-local notice contains no private reasoning, and private reasoning is never sent as user-visible answer text.
   - Replay repair does not mutate saved session transcripts, original stop reasons, usage metrics, or thinking signatures.
   - If the request's model, provider, or API switches, or reasoning is turned off, this narrow request repair is skipped and existing conversion policy applies; opaque signatures and cross-model conversions retain their original provider semantics.
   - A per-response output-token cap does not cap total task tokens or guarantee completed task execution; existing repair and deadline limits continue to apply.
   - The contract suite [reasoning-length-replay.test.ts](https://github.com/panmorphic/pancode/blob/main/tests/extended/reasoning-length-replay.test.ts) covers it.

---

## Subscription Catalog Models

Subscription models are registered and managed as standard HTTP/cloud connections:

- **`openai-codex` (ChatGPT Plus/Pro OAuth):** Maps to catalog-backed Codex model ids surfaced by `pancode configure --list` and `pancode models` via a browser-minted subscription OAuth token, supporting chat, vision, and tool use. Its serving window is read from the Codex backend; before the backend answers the window is unknown.
- **`anthropic-max` (Claude Pro/Max OAuth):** Powers chat and workers with Claude model ids that the account's Models API lists live. Discovery calls `https://api.anthropic.com/v1/models` with the same refreshed OAuth token inference uses, never an API key, pages through the listing 1,000 rows at a time, and takes each row's display name and creation date; capabilities still come from the `pi-ai` catalog row of the same id. A failed listing falls back to the labeled cached snapshot or catalog, and a 401 or 403 marks the failure as authentication. Main-turn requests on this runtime default to the 1-hour cache retention, as [prompt cache retention](#prompt-cache-retention-and-keepalive) describes. It relies on the engine's Anthropic OAuth provider. During auth initialization it prints the usage-terms caveat: `Connects with your Claude Pro/Max subscription via OAuth (the same path Claude Code uses). Using subscription credentials outside Anthropic's first-party apps may not align with their terms of service; enable at your own discretion.`
- **`copilot-sdk` (GitHub Copilot through the official SDK):** Lists the models the signed-in account's Copilot policy has enabled, live through the SDK, and takes each model's capabilities from that listing. The window is the prompt budget Copilot enforces for the model's long-context tier when the listing publishes one and the connection has not opted out with `contextTier: default`, else its default tier. Until the listing reports them a model has tools on, reasoning and vision off, a 128,000-token window and 16,384 output tokens ([copilot-sdk.ts](../../src/domains/providers/runtimes/copilot/copilot-sdk.ts)). The cached listing records each model's window per tier, so a process that has not listed yet gives a connection the window of its own tier, including right after the connection switches between the default and `long_context` tiers; a cached listing without that per-tier record makes the connection list afresh. PanCode's own compaction summaries, post-tool-batch folded reseeds and allowlisted `memory.history` calls are sent with `billable: false` ([stream.ts](../../src/engine/copilot/stream.ts), [loop.ts](../../src/engine/loop.ts), [background-route.ts](../../src/domains/memory/background-route.ts)). On Claude models, `pinnedSystemBlocks` ([open.ts](../../src/engine/copilot/stream/open.ts)) sets `cacheBreakpoint: true` on the session system block as well as the static pinned block. Idle Copilot conversations stay open across branch navigation, and a settled leaf fork clones and reuses its closed parent conversation when the prefix, system blocks, tools, model, reasoning effort, context tier and ledger boundary match, reseeding otherwise ([pool.ts](../../src/engine/copilot/stream/pool.ts)). Worker result-contract repairs on `copilot-sdk` are sent as user turns rather than synthetic assistant tool calls so the session cache survives ([result.ts](../../src/engine/worker-run/result.ts)). A mid-answer Copilot runtime exit classifies at stage `transport` with class `stream_dropped` (advice: resend) rather than a provider error ([call-failure.ts](../../src/core/call-failure.ts)). It has no catalog row, so its cost is unknown unless the connection declares `pricing`; setup, consent and accounting are in [GitHub Copilot](../guide/configuration-and-connections.md#github-copilot).

- **`antigravity` (Antigravity CLI over ACP):** Runs as a `kind: "acp"` fleet connection (`src/domains/providers/runtimes/antigravity.ts`), serving workspace-edit and read-only recipes (including read-only shadow recipes) under PanCode's permission denials and read-only mode guard ([ACP](acp.md#delegation-peers-in-the-transcript)). Live model choices come from `agy acp`'s `session/new` config options through `listAcpPeerModels`. Plan quota limits are read by [antigravity-provider.ts](../../src/domains/quota/antigravity-provider.ts) via `agy usage --json` (agy 1.5.22 and later), parsing each bucket's `remaining_fraction` and `reset_time` into `5h` and `Weekly` windows while identifying the active login from `antigravity-oauth-token` file metadata alone without reading the credential or calling a Google endpoint.

---

## Inception Mercury

The `inception` runtime ([inception.ts](../../src/domains/providers/runtimes/cloud/inception.ts)) lists models live from `/v1/models` and offers `mercury-3`, `mercury-2.5`, `mercury-2` and `mercury-edit-2` as known models, with `mercury-3` as its curated default.

- Chat goes through `/v1/chat/completions`. The runtime declares no reasoning capability, and every Mercury chat model gets `reasoning_effort: "instant"` pinned on every request, because Mercury reasoning is not observable over the API; `mercury-3` would otherwise reason at the backend default and PanCode would strip that reasoning.
- Fill-in-the-middle goes through `/v1/fim/completions` on the connection's `defaultModel`, or `mercury-edit-2` when none is set.
- `mercury-decide` answers typed decisions at `/v1/decisions` through the runtime's `decide` verb, the backend System One uses. A row that serves only decisions is left out of the chat model list and carries `decisions: true` with chat, tools and FIM off, and selecting `mercury-decide` for chat fails with `mercury-decide supports typed decisions only; use mercury-3 for chat`.

## Prompt cache retention and keepalive

Cache retention for a request resolves in this order ([provider-diagnostics.ts](../../src/engine/provider-diagnostics.ts) `effectiveCacheRetention`): the request's own `cacheRetention`, then the connection's `cache.retention`. On the Anthropic Messages API two more steps follow: `PANCODE_ANTHROPIC_CACHE_RETENTION` (`none`, `short` or `long`), then, for main-turn requests, the runtime's main-thread default. Anything left unresolved keeps `pi-ai`'s default. `anthropic-max`, the API-key `anthropic` runtime and `openrouter` declare a main-thread default, which on OpenRouter reaches only the `anthropic/*` routes that use the Messages API: their main turns ask for the 1-hour (`long`) retention, because at 5 minutes every pause between turns, where the keepalive stands down, would rewrite the whole prefix. A 1-hour cache write costs twice the input price. Side calls and workers do not inherit that main-thread default.

On `api.anthropic.com` `pi-ai` continues an Anthropic message thread, so a follow-up request sends only the new messages. PanCode's engine guards the idle case: a continuation whose previous reply is more than 270 seconds old, on either clock, goes out as a new thread with the full messages, system and tools (`THREAD_IDLE_LIMIT_MS` in [anthropic-response.ts](../../src/engine/apis/anthropic-response.ts)). The keepalive below and the pre-warm send full requests (`disableContinuation`). See the [library boundary](pi-boundary.md) for what each side handles.

While the orchestrator's turn waits on its own tools, `chat.cacheKeepalive` (on by default) replays the turn's last request with a minimal output cap shortly before the hosted cache entry expires ([cache-keepalive.ts](../../src/engine/cache-keepalive.ts), [turn-keepalive.ts](../../src/session-control/turn-keepalive.ts)).

- The entry lifetime comes from the route. Anthropic uses the lifetime the `pi-ai` catalog declares for the retention in force. OpenAI Responses uses a declared lifetime, else the one `pi-ai`'s adapter asks for under long retention (24 hours, or 30 minutes on a model in explicit prompt-cache mode) and 5 minutes otherwise. The in-prefix summary judges expiry by the same lifetime. Codex rejects `prompt_cache_retention`, so it assumes OpenAI's 5-minute floor. `copilot-sdk` assumes a 5-minute lifetime for idle cache telemetry, while `cacheKeepaliveRoute` refuses refreshes on it because clone-and-resume replays cannot safely cap output across Copilot models. A route with no known lifetime is not refreshed.
- A refresh fires at 90% of the lifetime, leaving at least 10 seconds of margin, and runs only when its expected saving, the cache-miss surcharge minus the price of the refresh and of the refreshes already sent for the same awaited request, is at least $0.05. The awaited request avoids one miss at most, so the refreshes for it never cost more than that miss in total. A refresh whose usage reports a cache read of zero ends the keepalive; an omitted read count is unknown and does not.
- The output cap is 1 token on Anthropic and 16 tokens, the API minimum, on OpenAI Responses and Codex. `pi-ai` sends that cap as `max_output_tokens` on both; a model whose `compat.supportsMaxOutputTokens` is `false` cannot cap the replay, so it is not refreshed. Anthropic budget thinking needs `max_tokens` above its budget, so a budget-thinking request is not refreshed.
- The keepalive follows one request for up to 2 hours while an attached dispatch is running and up to 1 hour on any other tool. It stands down between turns and while a parked permission ask or an `ask_user` interview waits on a person.
- Each refresh is admitted against the session cost ceiling at the refresh's cold price (warm cost plus missed-cache surcharge, in case the provider evicted the entry early), holds the route's endpoint slot, is journaled under the `prewarm` agent role with purpose `keepalive` and is recorded on the session ledger as a hidden `prewarm` entry with `trigger: "keepalive"`, its economics and the cache usage it observed.

## Local Runtime Resolution & Quirks

### LM Studio Host and Instance Resolution

LM Studio lists downloadable model keys alongside loaded model instances, and instances hosted on a peer connection also appear in discovery. To prevent duplicate instance loading:
- PanCode resolves a requested model id against the connection host's currently loaded instances.
- Bare keys that already have a resident instance are never sent as raw keys, which avoids duplicate GPU allocations.
- Resolution prefers the instance named by the connection's `defaultModel`, then an instance that no other configured LM Studio host also reports.
- An instance that another connection also reports is a peer projection and is noted as `also loaded on <connections>`.
- Unloaded keys can trigger the server's just-in-time load policy. Explicit REST loading requires a lifecycle other than `user-managed` and configured load options; `user-managed` never grants PanCode explicit load or unload authority.
- Only recognized resource-capacity errors permit fallback eviction of PanCode-owned instances. Invalid options and authentication errors do not; a failed replacement triggers a bounded restoration attempt.

### llama.cpp Residency and Sleep Handling

To maintain router availability during model switches and idle states:
- Residency refuses to act when the requested model is not in the router's listing, with an error that names the wire model id to fix.
- If a replacement load fails, the reconciler reloads the previously evicted model to keep the slot occupied.
- When the llama.cpp router reports an idle model as `sleeping`, PanCode recognizes it as resident rather than requesting another load.

Router metadata, load, unload, and polling requests carry the connection's configured headers and credentials and honor cancellation. User-managed connections remain observe-only. Recovery of a model displaced during reconciliation has a separate bounded deadline so cancellation does not abandon restoration immediately.

### Probed Context Window Precedence

A loaded context window that the server reports through `/v1/models` or a runtime probe takes precedence over static or advertised catalog values. PanCode adopts that measured window for all subsequent token budgeting and compaction decisions.

### Thinking Levels and vLLM Token Budgets

- `--thinking max` resolves to the highest thinking budget or effort level the active model runtime supports.
- For vLLM connections, thinking token budgets are explicitly bounded (`thinking_token_budget`) so reasoning tokens do not consume the complete response ceiling, which reserves headroom for the final answer.

### `/model` Fuzzy Ranking

Interactive `/model` search applies fuzzy matching across provider-qualified search strings. Direct `connection/model` matches outrank proxy-carried model ids while preserving availability, health status, and favorite marks.

## Promotion path

1. Capture raw probes and field notes in an operator-selected lab notebook or scratch location. Product docs hold curated behavior, not raw logs.
2. Add or update an entry in `<configDir>/model-profiles.yaml` with capabilities, thinking behavior and a recommended output budget, and add a catalog overlay for sampling when the model needs a preset.
3. Refresh `/model` with `R` and verify the selected row reports the expected source and capabilities.
4. Promote the cleaned profile into the packaged `models/profiles.yaml` only when the model family is ready to bless for PanCode users.
5. Promote the cleaned field note into a cookbook, guideline, or community blog post.
