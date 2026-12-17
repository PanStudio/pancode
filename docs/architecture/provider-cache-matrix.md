# Provider Prefix-Cache Matrix

This page maps prompt-cache semantics, billing multipliers, invalidation rules, usage telemetry, and PanCode wire controls across every route tier in the prefix-cache sprint. Use it to decide which wire controls apply to a route, which telemetry fields distinguish a cache miss from an omitted count, and which backend behaviors remain unverified pending empirical probes.

Related architecture docs: [Context Engine](context-engine.md), [Prompt Compilation](prompt-compilation.md), [Prompt Envelope and Tools](prompt-envelope-and-tools.md), and [Worker context inheritance](worker-context.md).

Every unverified specification or proxy behavior is marked `unknown` rather than inferred. Verification dates reflect documentation or engine configuration checked on `2026-12-17`.

## Route Tier Matrix

| Tier & Route | Trigger mechanism | Min cacheable length & granularity | TTL options & write/read multipliers | Max breakpoints | Invalidation rules | Usage / cache telemetry fields reported | PanCode wire controls | Verification status & date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **P0: Anthropic Messages API** | Automatic top-level `cache_control` or explicit block `cache_control: { type: "ephemeral", ttl? }` | 512 tokens (Fable/Mythos 5.x, Opus 5/5.5, Sonnet 5.5, Haiku 5.5); 1,024 tokens (Opus 4.8/4.1/4, Sonnet 5/4.6/4); 2,048 tokens (Mythos Preview, Opus 4.7); 4,096 tokens (Opus 4.6/4.5, Haiku 4.5); 20-block lookback | 5m (1.25x write) or 1h (2x write); reads 0.1x, 0.05x (Opus 5.5, Sonnet 5.5), or 0.025x (Fable/Mythos 5.1/5.2) | 4 | Strict prefix order `tools -> system -> messages`; thinking-block changes and `output_config.effort` changes invalidate downstream prefix unless mid-conversation effort pinning is supported | `input_tokens` (post-last-breakpoint), `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`, `cache_creation.ephemeral_1h_input_tokens` | `src/engine/apis/anthropic-system-split.ts`, `src/engine/apis/anthropic-response.ts`, `src/engine/apis/anthropic-diagnostics.ts`, `src/engine/provider-diagnostics.ts`, `src/domains/prompts/compiler.ts`, `src/domains/providers/runtimes/cloud/anthropic.ts`, `src/engine/apis/cache-family.ts`, `src/engine/cache-keepalive.ts` | Verified from Anthropic docs (`2026-12-17`) |
| **P0: Anthropic Claude Pro/Max OAuth** | Same `anthropic-messages` wire shape as Messages API (`Bearer` OAuth + beta headers); full Messages API parity verified on `claude-haiku-5-5:low` (wire model id uses hyphen `claude-haiku-5-5`) | Same as Messages API (verified empirically on `claude-haiku-5-5:low`) | Same as Messages API (PanCode sets `mainThreadCacheRetention: "long"` for 1h TTL on main thread; cross-turn and cache-preserving-fork reuse verified) | 4 (4-breakpoint budget accepted empirically) | Same as Messages API (cross-turn and cache-preserving-fork reuse achieved `94.1%–95.1%` cache read with `$0.0000` break USD) | `cache_read_input_tokens` and `cache_creation_input_tokens` reported cleanly on `message_start` / `message_delta` (full Messages API parity verified) | `src/domains/providers/runtimes/cloud/anthropic-max.ts`, `src/engine/apis/anthropic-system-split.ts`, `src/engine/apis/anthropic-response.ts`, `src/engine/apis/anthropic-diagnostics.ts` | Verified empirically (`2026-12-17`) on `claude-haiku-5-5:low` |
| **P0: OpenAI Responses API** | GPT-5.6+: implicit latest-message breakpoint plus explicit `prompt_cache_breakpoint`, plus `prompt_cache_key` / `session-id` routing; earlier models: automatic prefix with `prompt_cache_key` and `prompt_cache_retention` | GPT-5.6+: 1,024 min visible tokens, exact boundary; earlier models: 1,024 min tokens, 128-token rounding | GPT-5.6+ Responses: `30m` (1.25x write) or `12h` (2.5x write), reads 0.1x or 0.05x (GPT-6.3/6.2 Astra, 6.2/6.1 Sol, 6.1 Terra); earlier models: `in_memory` (5 to 10m / up to 1h) or `24h` | GPT-5.6+: max 4 cache writes (3 explicit + 1 implicit), lookup first 2 + latest 50 explicit; earlier models: automatic (0 explicit) | Any prefix byte or item change before the breakpoint; reasoning effort changes invalidate unless carried via mid-conversation `configuration_update` | `usage.input_tokens_details.cached_tokens` (Responses), `prompt_cache_diagnostics` on `response.completed` when `comparison_response_id` is sent | `src/engine/apis/openai-system-split.ts`, `src/engine/apis/openai-cache-diagnostics.ts`, `src/engine/apis/cache-family.ts`, `src/engine/apis/responses-transport.ts`, `src/engine/apis/responses-websocket.ts`, `src/engine/cache-keepalive.ts` | Verified from OpenAI docs (`2026-12-17`) |
| **P0: OpenAI Codex subscription** | `prompt_cache_key` + `session-id` routing affinity and `x-codex-turn-state` sticky routing; Turn 1 install-wide pinned-head hits verified (`10,240` main, `4,480` workers) | `128`-token cache-read reporting granularity confirmed empirically (`4,480`, `10,240`, `12,544`, `14,592`, `14,720`); PanCode enforces item-granular splits because changed leading items miss in full | Official spec `unknown`; rejects `prompt_cache_retention`; PanCode assumes 5m floor (`300_000` ms) | 0 explicit (backend rejects `prompt_cache_breakpoint`) | Official spec `unknown`; PanCode keeps tools in a leading `additional_tools` item and splits pinned vs session developer items; provider-side replica bounce / async KV write lag observed on reused WebSocket `continuation: "delta"` streams | `usage.input_tokens_details.cached_tokens` on Responses events reported in `128`-token increments (verified empirically on `gpt-6.1-sol`) | `src/engine/apis/codex-instructions-split.ts`, `src/engine/apis/codex-prompt-items.ts`, `src/engine/apis/codex-turn-state.ts`, `src/engine/apis/cache-family.ts`, `src/engine/apis/responses-transport.ts`, `src/engine/apis/responses-websocket.ts`, `src/engine/cache-keepalive.ts`, `src/domains/providers/cache-deployment.ts` | Verified empirically on `gpt-6.1-sol` (`2026-12-17`); official spec `unknown` |
| **P1: GitHub Copilot SDK** | SDK 2.0.8 `systemMessage.contentBlocks` (`isStatic`, `cacheBreakpoint`) on `mode: "replace"` sessions; breakpoints forwarded to upstream Claude and OpenAI, while Gemini 4 runs implicit-only | Upstream Claude: `512`-token floor (cross-session hits observed); upstream OpenAI: `1,024`-token floor (cross-session hits observed); upstream Gemini 4: `4,096`-token floor (~`2,050`-token uncached tail) | Server TTL `unknown` (PanCode uses a 5m idle-telemetry floor `300_000` ms); billed in AI Credits / `nano-aiu` with model-specific `tokenPrices` and `longContext` tier | PanCode sets 1 breakpoint on non-Claude models (optimal on OpenAI) and 2 on Claude models; Gemini 4 runs implicit-only | Changing system prompt, tools, or session breaks Copilot delta continuation; cross-session prefix hits verified on upstream Claude and OpenAI | `assistant.usage`: `inputTokens` (inclusive of cache read + write), `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `copilotUsage.totalNanoAiu` | `src/engine/copilot/stream/open.ts`, `src/engine/copilot/stream/step.ts`, `src/engine/provider-diagnostics.ts`, `src/engine/cache-keepalive.ts` | SDK 2.0.8 surface, billing, and proxy forwarding verified via live probes (`2026-12-17`) |
| **P1: Antigravity / Gemini ACP** | `agy` 1.5.19 ACP drives its own agent loop; whether `agy` forwards `cacheControl` or uses Gemini implicit/explicit caching is `unknown` | Direct Gemini API: Gemini 4 implicit-only 4,096 min tokens (2,050-token uncached tail); `agy` ACP proxy behavior `unknown` | Direct Gemini 4 API: 0.05x reads, 1.25x writes + 5m min TTL starting `2027-01-12`, RAM 24h / SSD 12h; `agy` ACP billing/TTL `unknown` | Direct Gemini 4 API: 0 explicit (implicit-only); Gemini 3/2.5: explicit + implicit; `agy` ACP `unknown` | Direct Gemini 4 API: fixed 4-part prefix order with `tools` before `system_instruction`; `agy` ACP `unknown` | Whether `agy` exposes `cachedContentTokenCount` in ACP `usage` / `tokenUsage` is `unknown` (pending empirical probe) | `src/domains/providers/runtimes/antigravity.ts`, `src/acp/antigravity-shims.ts` | Gemini API verified; `agy` ACP proxy behavior `unknown` (`2026-12-17`) |
| **P2: Radiance behind `llama-swap`** | Automatic prefix cache (`--prefix-resume nearest` vs `exact`) with hybrid linear-state checkpoints; admin endpoints `DELETE /sessions/<label>?keep_tokens=N` and `POST /reset_prefix_cache` | 4-token attention KV pages; hybrid linear-state checkpoints every `--checkpoint-interval` (default 2,048 tokens) | `--prefix-cache-ttl` (default 3,600s); `checkpoint-slots: 40` in pinned host RAM; local (no API write/read multipliers) | 0 explicit (automatic) | Any prefix divergence past nearest checkpoint; `llama-swap` serves one model container at a time (preloaded model with `globalTTL: 0`), so any model swap stops the container and drops every cached prefix | `system_fingerprint` starting with `"radiance"`, `usage.prompt_tokens_details.cached_tokens`, `timings.cache_n` / `timings.prompt_n` (Chat Completions), `input_tokens_details.cached_tokens` (Responses), `cache_read_input_tokens` (Anthropic) | `src/engine/apis/openai-completions.ts`, `src/engine/provider-payload.ts`, `src/domains/dispatch/fleet-preflight.ts` | Live probe & source verified (`2026-12-17`) |
| **P2: llama.cpp behind `llama-swap`** | Automatic slot prefix cache (`--cache-prompt`, default on); per-request `cache_prompt` boolean | Token-level slot KV match within slot context (`-np 2 --kv-unified` with a 393,216-token shared pool on multi-slot profiles; `-np 1` on single-slot profiles) | In-memory while slot holds prefix; local (no API multipliers) | 0 explicit (automatic) | Prefix token divergence or slot eviction; `llama-swap` runs one container at a time, so model swap drops the KV cache | `timings.cache_n`, `timings.prompt_n`, and `usage.prompt_tokens_details.cached_tokens` | `src/engine/apis/openai-completions.ts`, `src/engine/provider-payload.ts`, `src/domains/providers/cache-deployment.ts`, `src/domains/dispatch/fleet-preflight.ts` | Observed engine config & source (`2026-12-17`) |
| **P2: Strata behind `llama-swap`** | Automatic RAM conversation cache (`--conversation-cache-mib`, observed `5120 MiB` for up to 4 parked conversations) with SSD spill tier (up to `32768 MiB`) | Exact token granularity `unknown` (pending live probe); observed `--kv int8 --kv-resident 32768` | `llama-swap` `ttl: 600` (unloads container after 10 min idle, dropping conversation cache); local (no API multipliers) | 0 explicit (automatic) | Container unload on 10 min idle or model swap; exact prefix invalidation granularity `unknown` | `unknown` (pending live probe) | `src/engine/apis/openai-completions.ts` (generic OpenAI-compatible usage parsing) | Startup logs observed; usage reporting & granularity `unknown` (`2026-12-17`) |
| **P3: Stock vLLM APC** | Automatic Prefix Caching (`--enable-prefix-caching`) via block-hash KV reuse | Fixed KV block size (`--block-size`, default 16 tokens); only full blocks are hashed and reused | In-memory LRU eviction (no fixed TTL); local / self-hosted | 0 explicit (automatic) | Any token change inside a block invalidates that block and all subsequent blocks; multimodal hashes and adapter/salt changes partition cache keys | OpenAI-compatible `usage.prompt_tokens_details.cached_tokens` | `src/domains/providers/cache-deployment.ts` (binds version only; warming stays `unsupported` with `vllm-scheduler-unverified`) | Verified from vLLM docs (`2026-12-17`) |
| **P3: Stock SGLang RadixAttention** | Automatic RadixAttention prefix tree (enabled by default unless `--disable-radix-cache`) | Token-level radix tree nodes (paged by `--page-size`, default 1 token) | Eviction policy controlled by `--radix-eviction-policy` (`lru` or `lfu`); local / self-hosted | 0 explicit (automatic) | Any prefix divergence branches the radix tree; cache capacity pressure evicts leaf nodes under the configured policy | OpenAI-compatible `usage.prompt_tokens_details.cached_tokens` | None (contract fixture only) | Verified from SGLang docs (`2026-12-17`) |
| **P3: Stock llama.cpp server** | Automatic slot KV reuse (`--cache-prompt`, default on) with optional `id_slot` affinity and `cache_prompt` request flag | Token-level slot KV match | In-memory slot residency (no TTL); optional slot save/restore endpoints | 0 explicit (automatic) | Prefix divergence recomputes from the first differing token; slot reuse across unrelated prompts evicts prior KV state | `timings.cache_n`, `timings.prompt_n`, `usage.prompt_tokens_details.cached_tokens` | `src/engine/apis/openai-completions.ts`, `src/domains/providers/cache-deployment.ts` | Verified from llama.cpp server README (`2026-12-17`) |

---

## P0: Anthropic Messages API and Claude Pro/Max

**Verified source (`2026-12-17`):** [Anthropic Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

### Verified Messages API contract

- **Trigger modes:** Anthropic supports both automatic top-level `cache_control` (which places the cache breakpoint at the last cacheable block automatically) and explicit block-level `cache_control: { type: "ephemeral", ttl?: "1h" }`.
- **Minimum cacheable prefix length:**
  - `512` tokens: Fable/Mythos 5.x, Opus 5, Opus 5.5, Sonnet 5.5, Haiku 5.5.
  - `1,024` tokens: Opus 4.8, Opus 4.1, Opus 4, Sonnet 5, Sonnet 4.6, Sonnet 4.
  - `2,048` tokens: Mythos Preview, Opus 4.7.
  - `4,096` tokens: Opus 4.6, Opus 4.5, Haiku 4.5.
- **Lookback and breakpoint limit:** At most `4` explicit breakpoints per request, with a `20`-block lookback window when matching prior cached blocks.
- **TTL and billing multipliers:**
  - `5m` ephemeral TTL: `1.25x` base input price on cache write.
  - `1h` ephemeral TTL: `2x` base input price on cache write.
  - Cache read multipliers: `0.1x` standard, `0.05x` on Opus 5.5 and Sonnet 5.5, and `0.025x` on Fable/Mythos 5.1 and 5.2.
- **Invalidation rules:** Prefix matching evaluates blocks strictly in `tools -> system -> messages` order. Editing tool schemas invalidates `system` and `messages`; editing `system` invalidates `messages`. Changes to thinking blocks or `output_config.effort` invalidate downstream cached blocks unless the model supports mid-conversation effort pinning.
- **Usage fields:** `input_tokens` counts only uncached tokens after the last cache breakpoint (not the full prompt). Cache counters arrive as `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`, and `cache_creation.ephemeral_1h_input_tokens`.

### Claude Pro/Max OAuth status

PanCode's `anthropic-max` runtime (`src/domains/providers/runtimes/cloud/anthropic-max.ts`) sends OAuth `Bearer` tokens and the `oauth-2025-04-20` beta header to `https://api.anthropic.com` over the same `anthropic-messages` wire family.

**Verified empirically (`2026-12-17`, commit `03fadda879`) on `claude-haiku-5-5:low`:** Full Messages API parity is confirmed on OAuth. The backend reports `cache_read_input_tokens` and `cache_creation_input_tokens` cleanly, accepts the 4-breakpoint budget, and uses the hyphenated wire model id `claude-haiku-5-5`. Across scenarios S1, S2, and S7, cross-turn and cache-preserving-fork reuse achieved `94.1%–95.1%` cache read with `178` re-prefilled tokens across `1.79M` prompt tokens and `$0.0000` break USD.

### PanCode wire integration

- **System-prompt split (main and worker):** `splitAnthropicSystem` in `src/engine/apis/anthropic-system-split.ts` splits the compiled system block at the `pinnedPrefix` boundary (verified by SHA-256) so the install-wide prefix stays reusable across projects while staying within Anthropic's 4-breakpoint limit. When Pi's OAuth identity block precedes the split block, PanCode strips its separate `cache_control` marker because the pinned breakpoint covers it. `compileWorker` in `src/domains/prompts/compiler.ts` also emits `pinnedPrefix` for worker prompts, and `providerCallStage` in `src/engine/provider-diagnostics.ts` applies worker-scope splitting whenever `pancodeCallScope: "worker"` is set.
- **User-message canonicalization:** When `cacheRetention !== "none"`, `canonicalizeAnthropicMessages` inside `anthropicResponseStage` (`src/engine/apis/anthropic-response.ts`) normalizes non-whitespace `user` string message content to a single `{ type: "text", text }` block before outer `onPayload` hooks run. This prevents wire-shape flips between `content: [{ type: "text", text, cache_control }]` (while last) and plain `content: "..."` on subsequent turns after Pi advances the rolling `cache_control` breakpoint.
- **Retention policy:** Both `src/domains/providers/runtimes/cloud/anthropic.ts` and `src/domains/providers/runtimes/cloud/anthropic-max.ts` set `mainThreadCacheRetention: "long"` (1h TTL) on the main thread while keeping dispatched workers at 5m.
- **Response observation and thread recovery:** `anthropicResponseStage` in `src/engine/apis/anthropic-response.ts` records `cacheReadField: "sent"` only when `cache_read_input_tokens` is a finite nonnegative number, so a zero read is distinguished from an omitted field. It also restarts idle Anthropic message threads after `270_000` ms (`THREAD_IDLE_LIMIT_MS`) by rebuilding the full payload as `thread: { type: "create" }`.
- **Cache diagnostics:** `withAnthropicDiagnostics` in `src/engine/apis/anthropic-diagnostics.ts` appends the `cache-diagnosis-2026-04-07` beta and `diagnostics: { previous_message_id }` on calls to `api.anthropic.com`.
- **Mid-conversation effort pinning and keepalive:** `pinnedRequestEffort` in `src/engine/apis/cache-family.ts` pins top-level `output_config.effort` to `"low"` on models declaring `supportsMidConvoEffort`. `cacheKeepaliveRoute` in `src/engine/cache-keepalive.ts` permits 1-token keepalive replays on `anthropic-messages` except when budget thinking is active (`budget-thinking`), and sends replays with `disableContinuation: true` so server-side message threads are not disturbed.

---

## P0: OpenAI Responses, Chat Completions, and Codex

**Verified sources (`2026-12-17`):** [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching) and [OpenAI Chat Completions API Reference](https://developers.openai.com/api/reference/resources/chat).

### Verified OpenAI API contract

- **GPT-5.6 and later (explicit + implicit regime):**
  - Supports implicit caching at the latest message plus explicit `prompt_cache_breakpoint` markers.
  - Maximum `4` cache writes per request (`3` explicit breakpoints plus `1` implicit breakpoint). Cache lookup inspects the first `2` and the latest `50` explicit breakpoints.
  - Minimum cacheable length is `1,024` visible tokens, matched at the exact breakpoint boundary.
  - Responses API `prompt_cache_options.ttl`: `30m` at `1.25x` write price or `12h` at `2.5x` write price. Cache reads are `0.1x`, or `0.05x` on GPT-6.3/6.2 Astra, GPT-6.2/6.1 Sol, and GPT-6.1 Terra.
  - Supports `prompt_cache_options.prewarm: true` for explicit prewarming and `prompt_cache_options.comparison_response_id` for `prompt_cache_diagnostics` on `response.completed`.
- **Earlier OpenAI models (automatic prefix regime):**
  - Uses automatic prefix matching with `prompt_cache_key` routing affinity and `prompt_cache_retention` (`in_memory` for 5 to 10 minutes of inactivity and up to 1 hour, or `24h` extended retention).
  - Minimum cacheable length is `1,024` tokens, with cache hits reported in `128`-token increments.

### OpenAI Codex subscription (`chatgpt.com/backend-api`)

The official caching specification for the Codex subscription backend (`openai-codex-responses`) is `unknown`. PanCode's wire code enforces the following observed constraints:

- **Rejected parameters:** The backend rejects `prompt_cache_retention` and `prompt_cache_breakpoint`, so PanCode sends neither and assumes the 5-minute floor (`OPENAI_IN_MEMORY_CACHE_MS = 300_000`) in `src/engine/cache-keepalive.ts`.
- **Item-granular prefix layout:** `splitCodexInstructions` in `src/engine/apis/codex-instructions-split.ts` splits the leading developer system-prompt item into two separate developer items at the `pinnedPrefix` boundary so edits to project context do not miss the install-wide prefix. `withCodexPromptItems` in `src/engine/apis/codex-prompt-items.ts` moves tool declarations into a leading `additional_tools` developer item under the `functions` namespace whenever `prompt_cache_key` is active.
- **Sticky routing and prewarming:** `withCodexTurnState` in `src/engine/apis/codex-turn-state.ts` captures `x-codex-turn-state` from the turn's first SSE response header or WebSocket metadata event and echoes it on every subsequent request of that turn (and carries a `generate: false` warm's token into the turn's first request). `observeCacheDeployment` in `src/domains/providers/cache-deployment.ts` marks `openai-codex` as `warm: "bounded"` (`codex-generate-false`).
- **Empirical observations (`2026-12-17`, commit `03fadda879`, `gpt-6.1-sol`):**
  - **Granularity:** Confirmed `128`-token cache-read reporting granularity (`4,480`, `10,240`, `12,544`, `14,592`, `14,720`).
  - **Install-wide pinned-head hits on Turn 1:** Confirmed Turn 1 pinned-head reuse at `10,240` tokens on the main thread and `4,480` tokens on dispatched workers (via `573e32da44`) across 9/9 workers.
  - **Provider-side replica bounce / async KV write lag:** Reused WebSocket `continuation: "delta"` streams with the same `prompt_cache_key` and identical 2-item delta frames exhibited transient server-side cache drops, falling from `14,592` back to the `4,480` pinned head on one call and returning to `14,720` on the next call, or holding at `10,240` across the first 3 calls before jumping to `12,544` on call 4.

### PanCode wire integration (Responses and Codex)

- **System split on public Responses:** `splitOpenAISystem` in `src/engine/apis/openai-system-split.ts` splits the leading developer/system message into two `input_text` parts at `pinnedPrefix` on GPT-5.6+ models (`supportsExplicitPromptCacheMode`), placing `prompt_cache_breakpoint: { mode: "explicit" }` (with `ttl: "12h"` under long retention) on the pinned part while respecting `MAX_EXPLICIT_BREAKPOINTS = 3`.
- **Cache-family routing:** `src/engine/apis/cache-family.ts` routes both `openai-responses` and `openai-codex-responses` (`SESSION_ROUTED_APIS`) via content-derived `sessionId` values (sent as both `session-id` header and body `prompt_cache_key`): `pancode-m-<head>-<lane>` for main sessions (`withMainCacheRouting`), `pancode-w-<head>-<lane>` for workers (`workerCacheFamilyId`), and `pancode-s-<head>` for tool-free side calls (`sideCallCacheFamilyId`). Cross-process lane claims isolate concurrent sessions with the same head so they do not evict each other's history.
- **WebSocket continuation and delta transport:** `transportStage` (`src/engine/apis/responses-transport.ts`) and `responsesWebSocketFetch` (`src/engine/apis/responses-websocket.ts`) run both `codex` and public `api.openai.com` Responses traffic over persistent WebSockets with delta continuation (`previous_response_id`), ignoring `client_metadata`, `generate`, `max_output_tokens`, and `comparison_response_id` when deciding whether to send a delta frame. HTTP keepalives (`transport: "sse"`) call `keepResponsesWebSocketSession` so the idle socket stays open across the refreshed prefix.
- **Cache diagnostics and keepalive:** `cacheDiagnosticStage` in `src/engine/apis/openai-cache-diagnostics.ts` attaches `comparison_response_id` on `api.openai.com` GPT-5.6+ calls and records `responsesCacheDiagnostic` from `response.completed`. `cacheKeepaliveRoute` in `src/engine/cache-keepalive.ts` caps Responses and Codex keepalive replays at `16` output tokens (`OPENAI_RESPONSES_MIN_OUTPUT_TOKENS`) over HTTP SSE.

---

## P1: GitHub Copilot and Antigravity (Gemini)

**Verified sources (`2026-12-17`):**
- [GitHub Copilot Individual Billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing)
- [GitHub Copilot Models and Pricing](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing)
- [GitHub Copilot Request-Based Billing (Legacy)](https://docs.github.com/en/copilot/reference/copilot-billing/request-based-billing-legacy/copilot-requests)
- [Google AI Studio Context Caching](https://aistudio.google.com/docs/caching?auto_signin=false)

### GitHub Copilot SDK (`copilot-sdk`)

- **Billing model:** GitHub Copilot transitioned from legacy premium-request multipliers to AI Credits (`ai_credits` / `nano_aiu`), with per-model token rates (`inputPrice`, `outputPrice`, `cacheReadPrice`, `cacheWritePrice`) and an optional `longContext` pricing tier above `maxPromptTokens`. `copilotBillingTier` in `src/engine/cache-keepalive.ts` selects the `longContext` rate only when a `long_context` connection exceeds the default tier's `maxPromptTokens` cutoff.
- **Verified SDK 2.0.8 surface:**
  - `pinnedSystemBlocks` and `copilotSessionConfig` in `src/engine/copilot/stream/open.ts` open sessions with `systemMessage: { mode: "replace", content, contentBlocks }`, where `contentBlocks` carries `{ content, isStatic: true, cacheBreakpoint: true }` for the install-wide pinned prefix and a second block for the session layer (with `cacheBreakpoint: true` added only when the model id starts with `claude`).
  - `Step.usage` in `src/engine/copilot/stream/step.ts` parses `assistant.usage`: `inputTokens` includes both `cacheReadTokens` and `cacheWriteTokens`, so PanCode subtracts both to compute uncached `usage.input`. It also records `copilotUsage.totalNanoAiu`, `reasoningTokens`, and `reportedFields` so omitted cache counts are never treated as zero.
  - `cacheKeepaliveRoute` in `src/engine/cache-keepalive.ts` disables active keepalive replays on `copilot-sdk` (`reason: "output-uncapped"`) because clone-and-resume replays drop reasoning on Gemini and reject a 1-token cap beside reasoning effort on Claude; `lifetimeMs` still reports `300_000` ms (`COPILOT_CACHE_MS`) for idle-expiry telemetry.
- **Empirical live probe results (`2026-12-17`, SDK 2.0.8):**
  - **Upstream Claude:** `systemMessage.contentBlocks` breakpoints are forwarded, with a `512`-token minimum floor and cross-session cache hits observed.
  - **Upstream OpenAI:** `systemMessage.contentBlocks` breakpoints are forwarded, with a `1,024`-token minimum floor, `1` breakpoint optimal, and cross-session cache hits observed.
  - **Upstream Gemini 4:** Runs implicit-only with a `4,096`-token minimum floor and an approximately `2,050`-token uncached tail.

### Antigravity (`agy` 1.5.19 ACP) and Gemini API

Direct Gemini API caching rules and `agy` ACP proxy behavior are tracked separately because PanCode does not speak the Gemini HTTP API directly on this route.

- **Verified direct Gemini API contract (`2026-12-17`):**
  - **Gemini 4 (implicit-only):** Minimum `4,096` tokens, `0.05x` cache read multiplier, `1.25x` cache write multiplier with a `5m` minimum TTL taking effect `2027-01-12`, a `2,050`-token uncached tail, storage residency of `24h` in RAM and `12h` on SSD, and a fixed 4-part prefix order with `tools` placed before `system_instruction`.
  - **Gemini 3 and 2.5:** Support both explicit cached-content resources and implicit prefix caching.
- **PanCode `agy` ACP integration:** `src/domains/providers/runtimes/antigravity.ts` runs `agy acp` as an external ACP agent (`api: "acp-agent"`, `provider: "google"`). `createAntigravityShims` in `src/acp/antigravity-shims.ts` enforces minimum `agy` version `1.5.1`, passes the appended system prompt in `session/new` `_meta.antigravity.systemPrompt.append` when advertised, mediates tool permissions in `default` mode, and sums numeric fields from ACP `usage` / `tokenUsage` in `settleTurn`.
- **Unverified proxy behavior (`unknown`):** Because `agy` owns its own model loop and upstream requests, whether `agy` 1.5.19 forwards any `cacheControl` directives or exposes `cachedContentTokenCount` in ACP `usage` / `tokenUsage` responses is `unknown (pending empirical probe)`.

---

## P2: Local Engines (Observed Engine Config and Source, `2026-12-17`)

Local P2 engines sit behind `llama-swap`, which manages container lifecycle and model residency. Because `llama-swap` serves one model container at a time in single-container deployments, any model swap stops the active container and discards its in-memory prefix cache.

### Radiance (`radiance` 2.10.1 + PR #1338 behind `llama-swap`)

- **Cache architecture:** 4-token attention KV pages paired with hybrid linear-state checkpoints every `--checkpoint-interval` tokens (default `2048`). Configured with `checkpoint-slots: 40` in pinned host RAM, `--prefix-resume nearest` (versus `exact`), and `--prefix-cache-ttl` (default `3600` seconds).
- **Control endpoints:** Exposes `DELETE /sessions/<label>?keep_tokens=N` for partial session truncation and `POST /reset_prefix_cache` to flush cached prefixes.
- **Residency:** When `llama-swap` keeps a preloaded model with `globalTTL: 0`, swapping to another model stops the container and drops every cached prefix.
- **Observed live wire telemetry (`2026-12-17`):** Radiance 2.10.1 responses include `system_fingerprint` starting with `"radiance"`, `usage.prompt_tokens_details.cached_tokens`, and `timings.cache_n` / `timings.prompt_n` on Chat Completions (as well as `input_tokens_details.cached_tokens` on Responses and `cache_read_input_tokens` on Anthropic-compatible endpoints).
- **PanCode wire controls (shared across P2 local engines):**
  - `settledCacheWriteField` in `src/engine/apis/openai-completions.ts` records `cacheWriteField: "not-applicable"` when `promptTokensObserved` and `cacheReadField === "sent"` hold for local `timings.cache_n` / `timings.prompt_n` responses (whenever the runtime is not `litellm`) or for Radiance `system_fingerprint` responses, preventing local OpenAI-compatible streams from reporting omitted write fields as unknown telemetry.
  - `src/domains/dispatch/fleet-preflight.ts` performs non-swapping `modelResident` probing during connection preflight: it reads model-catalog `status` fields when present, queries `GET /running` on `llama-swap` endpoints (`owned_by === "llama-swap"`), and queries `GET /api/ps` on Ollama endpoints so dispatch never wakes or swaps a sleeping container just to check residency.
  - `toolsRemovedRound` in `src/engine/provider-payload.ts` preserves `tools[]` with `tool_choice: "none"` on `openai-completions` rounds that carry `response_format` (keeping the stripped payload as a single fallback), so tools-first local chat templates do not break their cached prefix on structured-output rounds.

### llama.cpp (build 13235 behind `llama-swap`)

- **Cache architecture:** `--cache-prompt` is enabled by default. Multi-slot profiles use `-np 2 --kv-unified` (for example, a `393,216`-token shared KV pool), while single-slot profiles use `-np 1`.
- **Residency:** `llama-swap` runs one container at a time, so any model swap drops the KV cache.
- **Usage telemetry and PanCode wire controls:** Reports `timings.cache_n`, `timings.prompt_n`, and `usage.prompt_tokens_details.cached_tokens`. `src/engine/apis/openai-completions.ts` sets `cache_prompt: options?.cacheRetention !== "none"` on supported local runtimes, parses both `timings.cache_n` (`backendCompletionTimings`) and `usage.prompt_tokens_details.cached_tokens`, and marks `cacheReadField` / `cacheWriteField` as `sent` or `omitted`. `observeCacheDeployment` in `src/domains/providers/cache-deployment.ts` probes `/props` and `/slots` (without waking sleeping models) before admitting bounded warming on `llamacpp`.

### Strata (`0.2.29-cuda13` behind `llama-swap`)

- **Observed startup configuration (125B `IQ2_XS` quantization):** Runs with `--kv int8 --kv-resident 32768`, an automatic RAM conversation cache of `5120 MiB` (`--conversation-cache-mib`) holding up to `4` parked conversations, and an SSD spill tier of up to `32768 MiB`.
- **Residency:** `llama-swap` configures `ttl: 600`, unloading the container after 10 minutes of inactivity and dropping the conversation cache.
- **Unverified fields (`unknown`):** Usage and cache-token reporting fields and exact prefix matching granularity are `unknown (pending live probe)`.

---

## P3: Stock Reference Engines (Contract Fixtures Only)

P3 engines are reference targets for cache-contract fixtures rather than active fleet hosts.

**Verified sources (`2026-12-17`):**
- **Stock vLLM APC:** [vLLM Automatic Prefix Caching](https://docs.vllm.ai/en/latest/features/automatic_prefix_caching/). Uses block-level KV hashing (`--enable-prefix-caching`, fixed `--block-size`, default `16` tokens) with LRU eviction; only complete blocks are reused. `observeCacheDeployment` in `src/domains/providers/cache-deployment.ts` checks `/version` for vLLM bindings but keeps warming `unsupported` (`vllm-scheduler-unverified`).
- **Stock SGLang RadixAttention:** [SGLang Radix Eviction Policy](https://docs.sglang.io/docs/advanced_features/radix_eviction_policy.md) and [SGLang Server Arguments](https://docs.sglang.io/docs/advanced_features/server_arguments.md). Maintains an automatic token-level radix tree of KV prefixes (on by default unless `--disable-radix-cache`), paged by `--page-size` and evicted according to `--radix-eviction-policy` (`lru` or `lfu`).
- **Stock llama.cpp server:** [llama.cpp Server README](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md). Provides automatic per-slot KV prefix reuse (`--cache-prompt`, default on), optional slot pinning via `id_slot`, and `timings.cache_n` / `usage.prompt_tokens_details.cached_tokens` telemetry.

---

## Empirical Probe Backlog

Status of empirical probes against live backends:

1. **GitHub Copilot proxy forwarding (verified `2026-12-17`):** Live probes on `copilot-sdk` 2.0.8 verified `systemMessage.contentBlocks` breakpoint forwarding and cross-session cache hits on upstream Claude (`512`-token floor) and OpenAI (`1,024`-token floor, 1 breakpoint optimal), and confirmed Gemini 4 runs implicit-only (`4,096`-token floor, ~`2,050`-token uncached tail).
2. **Radiance telemetry (verified `2026-12-17`):** Live probes on Radiance 2.10.1 verified `system_fingerprint` starting with `"radiance"`, `usage.prompt_tokens_details.cached_tokens`, and `timings.cache_n` / `timings.prompt_n`, enabling `cacheWriteField: "not-applicable"` settlement in `src/engine/apis/openai-completions.ts`.
3. **Antigravity (`agy` 1.5.19 ACP) cache and usage exposure (skipped):** Skipped because no active Antigravity subscription is available in this environment.
4. **Anthropic Claude Pro/Max OAuth (`anthropic-max`) vs Messages API parity (verified `2026-12-17`):** Live P0 runs on `claude-haiku-5-5:low` (`03fadda879`) confirmed full Messages API parity on OAuth (`cache_read_input_tokens` and `cache_creation_input_tokens` reported cleanly, 4-breakpoint budget accepted, wire model id `claude-haiku-5-5`, and `94.1%–95.1%` cache read with `$0.0000` break USD across S1, S2, and S7).
5. **OpenAI Codex subscription (`openai-codex`) server-side cache behavior (verified `2026-12-17`):** Live P0 runs on `gpt-6.1-sol` (`03fadda879`) confirmed `128`-token cache-read reporting granularity (`4,480`, `10,240`, `12,544`, `14,592`, `14,720`), Turn 1 install-wide pinned-head hits (`10,240` main, `4,480` on 9/9 workers), and provider-side replica bounce / async KV write lag on reused WebSocket `continuation: "delta"` streams.
6. **Strata (`0.2.29-cuda13`) usage telemetry and granularity (pending):** Run a live probe against a Strata deployment to record which usage fields (if any) report cached prompt tokens and the exact token granularity of RAM conversation-cache and SSD-spill hits.
