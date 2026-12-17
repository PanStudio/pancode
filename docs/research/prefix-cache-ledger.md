# Prefix-Cache Hill-Climbing Ledger

This ledger tracks the Phase 0 frozen baseline and every Phase 1+ optimization iteration for the prefix-cache hill-climbing sprint. Use it to compare candidate benchmark scoreboards against frozen baselines, verify keep or revert decisions, and record per-route noise bands, spend, and review sign-offs.

Provider wire semantics, TTL rules, and unverified backend behaviors are documented in [Provider Prefix-Cache Matrix](../architecture/provider-cache-matrix.md). Benchmark execution, statistical aggregation, and comparison logic live in `scripts/evals/prefix-cache-bench/run.ts`, `scripts/evals/prefix-cache-bench/scoreboard.ts`, `scripts/evals/prefix-cache-bench/stats.ts`, `scripts/evals/prefix-cache-bench/scenarios.ts`, and `scripts/evals/prefix-cache-bench/mock-providers.ts`.

## Sprint Contract

### Objective

Reduce avoidable prompt-prefix invalidation and cache-break cost across PanCode's main agent loop, dispatched workers, and side-role traffic across scenarios S1 through S10 without regressing correctness, test suites, or telemetry honesty.

### Metrics

- **Primary metrics:**
  - `rePrefilledTokens`: median re-prefilled prompt tokens per scenario cell (reported as `Main / Workers / Side / Total` and summed across active cells).
  - `breakUsd`: median estimated dollar cost of cache breaks per cell (summed across active cells).
- **Secondary metrics:**
  - `cacheReadRatio`: median percentage of prompt tokens served from prefix cache (`cachedTokens / promptTokens`), averaged across active cells.
  - `TTFT p50 / p95`: median time-to-first-token percentiles in milliseconds across replicate runs (meaningful on live routes or when `--fixture-prefill-ms-per-ktok` is non-zero).

### Guardrails

Every candidate change must satisfy all three guardrails before it can be kept:

1. **Scenario oracles:** Every executed scenario run must pass its automated oracle (`100.0%` oracle pass rate; zero oracle failures or regressions).
2. **Project tests and checks:** Relevant unit tests, typecheck, and lint checks must pass with no regressions.
3. **Telemetry honesty:** Omitted provider cache fields must remain marked unknown rather than coerced to zero, worker and side-role telemetry parity must stay intact, and fixture runs must never be presented as live provider measurements.

### Noise Band, Keep/Revert Rule, and Plateau Rule

`scripts/evals/prefix-cache-bench/stats.ts` derives the per-cell noise band for `N >= 3` replicate runs as:

```text
noiseBand = max(minFloor, 1.5 * IQR, 0.5 * spread)
```

- `minFloor` is `1,024` tokens for `rePrefilledTokens`, `$0.001` for `breakUsd`, and `0.5 pp` for `cacheReadRatio`.
- In deterministic fixture mode where `IQR = 0` and `spread = 0`, `noiseBand` collapses to `0`. In live mode, `minFloor` always applies.
- Aggregate noise bands combine per-cell bands in quadrature (L2 norm).

Comparison via `node --import tsx scripts/evals/prefix-cache-bench/run.ts --compare <baseline.json> <candidate.json>` enforces the sprint decision rules:

- **KEEP (exit code `0`):** Aggregate `rePrefilledTokens` decreases strictly beyond the aggregate noise band (`delta < -noiseBand`), zero scenario oracle failures occur, and no cell breaches a guardrail (`rePrefilledTokens`, `breakUsd`, `cacheReadRatio`, or `ttftP95Ms` worsening beyond its allowed band).
- **REVERT (exit code `1`):** Any scenario oracle fails or regresses, any cell breaches a guardrail, or aggregate `rePrefilledTokens` worsens beyond the aggregate noise band (`delta > noiseBand`).
- **INCONCLUSIVE (exit code `2`):** Zero oracle failures and zero guardrail breaches, with aggregate `rePrefilledTokens` delta inside the noise band (`|delta| <= noiseBand`). Inconclusive iterations are not kept unless re-run with tighter signal or higher replicate count (`N`).
- **Plateau rule:** Stop hill-climbing on a route after **3 consecutive iterations** with no accepted `KEEP` gain on that route.

---

## Entry 0: Phase 0 Frozen Fixture Baseline (`f840a0ef4c3e`, 2026-12-17)

This entry freezes the deterministic 3-replicate loopback fixture baseline across all 10 scenarios (`S1` through `S10`) and 3 mock provider engines (`30` cells, `90` total runs).

### Reproducible Command

```bash
node --import tsx scripts/evals/prefix-cache-bench/run.ts \
  --mode fixture \
  --route anthropic-mock/claude-sonnet-5.5 \
  --route openai-mock/gpt-6.2-sol \
  --route llamacpp-mock/qwen-local \
  --scenarios all \
  --runs 3 \
  --scale quick \
  --out <scratch>/baseline-fixture-3x
```

### Scope Disclosure

- **What this baseline measures:** Deterministic loopback `127.0.0.1` HTTP/SSE replay for Anthropic Messages (`anthropic-compat`), OpenAI Responses (`openai`), OpenAI Chat Completions (`llamacpp`), and `/v1/systemone`, using the exact prefix-hash, minimum cache length, granularity, and TTL simulation defined in `scripts/evals/prefix-cache-bench/mock-providers.ts`. It validates end-to-end PanCode agent-loop determinism, worker and side-role telemetry parity, and oracle stability.
- **What this baseline does not measure:** PanCode restricts OpenAI WebSocket continuation, `prompt_cache_diagnostics`, and Anthropic `cache-diagnosis-2026-04-07` to production hosts, so those wire paths are exercised only in `--mode live`. In `S6`, fixture mode validates in-turn TTL expiry against `--fixture-ttl-ms` (default `2000` ms) rather than the production 5-minute keepalive timer.
- **Live-route baselines:** Live baselines for P0 (Anthropic Max, OpenAI Codex), P1 (GitHub Copilot, Antigravity), and P2 (local Radiance, llama.cpp, Strata) are recorded in each provider lane's ledger entries with per-route empirical noise bands and settled spend tracking.

### Observed 3x Fixture Scoreboard (30 Cells, 90 Runs)

Every cell below completed `3/3` replicates with `100.0%` oracle pass rate, `IQR = 0`, `spread = 0`, and noise band `±0`. Role splits in `Re-Prefilled` use `M` (main), `W` (workers), `S` (side), and `Tot` (total); cells with a single number reflect main-only breaks unless suffixed with `W`.

| Route | Scen | Oracle | Cache Read % | Re-Prefilled Tokens | Break USD | Divergence / Verdict Notes | Spread / Noise Band |
| --- | --- | --- | ---: | ---: | ---: | --- | --- |
| `anthropic-mock/claude-sonnet-5.5` | S1 | 3/3 | 95.0% | 1,050 | $0.0028 | - | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S2 | 3/3 | 88.4% | 0 | $0.0000 | 9 unknown (forked Turn 1) | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S3 | 3/3 | 88.4% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S4 | 3/3 | 87.5% | 4,104M / 0W / 8,981S / 13,085Tot | $0.0353 | `n/a(6)`, `messages(3)` | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S5 | 3/3 | 88.4% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S6 | 3/3 | 58.0% | 30,496 | $0.0823 | in-turn TTL expiry | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S7 | 3/3 | 91.2% | 324 | $0.0009 | - | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S8 | 3/3 | 46.9% | 2,917 | $0.0079 | `runtime(3)` | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S9 | 3/3 | 79.4% | 3,136W | $0.0085 | worker playbooks | IQR=0, spr=0, band=±0 |
| `anthropic-mock/claude-sonnet-5.5` | S10 | 3/3 | 82.9% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S1 | 3/3 | 95.2% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S2 | 3/3 | 81.4% | 0 | $0.0000 | 9 unknown (forked Turn 1) | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S3 | 3/3 | 88.4% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S4 | 3/3 | 87.6% | 6,705 | $0.0126 | `messages(3)` | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S5 | 3/3 | 88.3% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S6 | 3/3 | 58.0% | 30,510 | $0.0572 | in-turn TTL expiry | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S7 | 3/3 | 88.5% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S8 | 3/3 | 47.1% | 2,761 | $0.0052 | `runtime(3)` | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S9 | 3/3 | 73.6% | 1,532W | $0.0029 | worker playbooks | IQR=0, spr=0, band=±0 |
| `openai-mock/gpt-6.2-sol` | S10 | 3/3 | 82.9% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S1 | 3/3 | 95.2% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S2 | 3/3 | 88.4% | 0 | $0.0000 | 9 unknown (forked Turn 1) | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S3 | 3/3 | 88.4% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S4 | 3/3 | 87.6% | 6,713 | $0.0006 | `messages(3)` | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S5 | 3/3 | 88.4% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S6 | 3/3 | 58.0% | 30,454 | $0.0027 | in-turn TTL expiry | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S7 | 3/3 | 88.6% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S8 | 3/3 | 47.1% | 2,763 | $0.0002 | `runtime(3)` | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S9 | 3/3 | 76.3% | 14,614W | $0.0013 | `tools(6)` | IQR=0, spr=0, band=±0 |
| `llamacpp-mock/qwen-local` | S10 | 3/3 | 82.9% | 0 | $0.0000 | - | IQR=0, spr=0, band=±0 |

### Aggregate Summary

- **Total Re-Prefilled Tokens (median sum):** `147,060` (`51,008` Anthropic mock, `41,508` OpenAI mock, `54,544` llama.cpp mock)
- **Total Break USD (median sum):** `$0.2204` (`$0.1377` Anthropic mock, `$0.0779` OpenAI mock, `$0.0048` llama.cpp mock)
- **Mean Cache Read Ratio:** `79.9%`
- **Oracle Pass Rate:** `100.0% (90/90)`
- **Replicate Variance:** `IQR = 0`, `spread = 0`, aggregate noise band `±0` across all 30 cells

These baseline numbers show four primary Phase 1 optimization targets visible even before live-route probes: in-turn TTL expiry (`S6`, `91,460` tokens across the three routes), compaction and working-set eviction (`S4`, `26,503` tokens including `8,981` side-role tokens on Anthropic), worker playbook tool and prompt divergence (`S9`, `19,282` worker tokens including `tools(6)` on llama.cpp), and mid-session model or runtime switching (`S8`, `8,441` tokens). On Anthropic, `S1` (`1,050` tokens) and `S7` (`324` tokens) also exhibit non-zero re-prefill where OpenAI and llama.cpp score `0`.

---

## Phase 1+ Sprint Iterations (through `67a8db6e9e`, 2026-12-17)

### Iter 1 (`pc-openai`, plateau, 0 kept): `workerCacheFamilyId` 4-per-key bucketing

- **Verdict:** **REVERTED** (lane reached plateau with `0` kept changes).
- **Hypothesis (H1):** Bucket `workerCacheFamilyId` keys at 4 workers per key to raise cross-worker cache reuse on OpenAI Responses.
- **Outcome:** Raised fixture `S2` and `S9` cache read ratios, but produced `0` primary `rePrefilledTokens` gain. Red-team review rejected the change because sharing one `prompt_cache_key` across concurrent workers risks OpenAI's ~15 RPM/key rate-limit thrashing.
- **Follow-ups:** H2 through H4 were logged for future OpenAI work.

### Iter 2 (`pc-anthropic`, `ffc1bb70ab` merged at `59c400d7df`): Canonicalize Anthropic user string messages

- **Verdict:** **KEEP**.
- **Change:** Canonicalize non-whitespace Anthropic `user` string message content to a single `{ type: "text", text }` block inside `anthropicResponseStage` (`src/engine/apis/anthropic-response.ts`) whenever `cacheRetention !== "none"`, preventing wire-shape flips after Pi moves the rolling `cache_control` breakpoint off reminder or continuation messages.
- **Measured impact (3x fixture vs Phase 0 baseline):**
  - `anthropic-mock/claude-sonnet-5.5` `S1`: `1,050 -> 0` tokens (`-$0.0028`).
  - `anthropic-mock/claude-sonnet-5.5` `S7`: `324 -> 0` tokens (`-$0.0009`).
  - `anthropic-mock/claude-sonnet-5.5` `S9`: `3,136 -> 1,464` tokens (`-$0.0045`).
  - Total reduction: `-3,046` re-prefilled tokens (`-$0.0082`); `90/90` oracles passed with zero regressions on OpenAI or llama.cpp mocks.

### Iter 3 (`pc-copilot`, `573e32da44` + `511ed9c4f5` merged at `05c29c2b70`): Worker `pinnedPrefix`, worker-scope splitting, and sibling fork ordering

- **Verdict:** **KEEP** (note: an earlier Iter 2 candidate combining `helperDeclaredFromStart` with announced handoff was reverted on this lane).
- **Change:** Emitted worker preamble `pinnedPrefix` in `src/domains/prompts/compiler.ts`, enabled worker-scope splitting in `src/engine/provider-diagnostics.ts` and `src/engine/worker-run/stream.ts`, preserved sibling fork prefix ordering in `src/engine/worker-run/finish.ts` (shared dynamic context before per-worker assignment), and lowered the worker prefix stagger floor to `1,024` tokens in `src/domains/dispatch/worker-dynamic-prompt.ts`.
- **Measured impact (live Copilot `S2`):**
  - `claude-haiku-5.5:low`: cache read `83.9% -> 86.7%`, TTFT p95 `2,653ms -> 1,604ms`.
  - `gpt-6-luna`: cache read `92.2% -> 96.7%`.

### Iter 4 (`pc-local-ctx`, `cfced0e4ef` + `a29de451f8` merged at `a230f0e985`): Route-aware eviction pricing and non-swapping local `modelResident`

- **Verdict:** **KEEP** (reverted `eval-iter1` and `eval-iter1b`, where JSON schema key re-sorting in `wireParameterSchema` increased `S6` token counts because TypeBox insertion order is already deterministic and more compact).
- **Change:** Added route-aware working-set head eviction pricing (`src/domains/context/working-set/policies/cache-price.ts`, `src/domains/context/working-set/contract.ts`) and non-swapping local `modelResident` probing (`GET /running` on `llama-swap`, `GET /api/ps` on Ollama) in `src/domains/dispatch/fleet-preflight.ts`.

### Iter 5 (Live Climb 1, `66aa528774`): Radiance telemetry, `response_format` tool preservation, and context-fold wiring

- **Verdict:** **KEEP**.
- **Change:** Settled `cacheWriteField: "not-applicable"` for local timings (non-LiteLLM) and Radiance fingerprints (`src/engine/apis/openai-completions.ts`), kept `tools[]` with `tool_choice: "none"` on `openai-completions` `response_format` rounds (`src/engine/provider-payload.ts`), widened `helperDeclaredFromStart` (`src/engine/worker-run/stream.ts`), and wired route-aware eviction pricing into `src/session-control/context-fold.ts`.
- **Measured impact (live Radiance `openai-compat`):**
  - Telemetry completeness: `0/30 -> 33/33` measured (`96.8%` cache read).
  - Live Radiance `S9` total re-prefill: `9,047 -> 4,689` (`-48%`).
  - Live Radiance `S9` worker re-prefill: `6,944 -> 3,100` (`-55%`).

### Iter 6 (Live Climb 2): Removing `stripFirst` on `contractFormat` rounds

- **Verdict:** **REVERTED**.
- **Change tested:** Removed `stripFirst` on `contractFormat` rounds.
- **Outcome:** Increased `S9` re-prefill on both the fixture (`14,614 -> 16,694` tokens) and live Radiance (`4,689 -> 5,392` tokens). Reverted immediately.

### Iter 7 (Live Climb 3, `67a8db6e9e`): Cache-preserving subagent fork for content-addressed HTTP APIs

- **Verdict:** **KEEP**.
- **Change:** Added cache-preserving subagent fork (`resolveCachePreservingForkPrefix` in `src/engine/worker-run/spec.ts`, mirrored in `src/domains/dispatch/attempt-spawn.ts`, captured in `src/session-control/chat-loop/session-commands.ts` and `src/domains/context/worker/select.ts`, with role delta in `src/engine/worker-run/finish.ts` and admitted-tool refusal enforcement in `src/engine/worker-run/round.ts` and `src/engine/worker-run/result.ts`). Active on content-addressed wire-controlled HTTP APIs (`anthropic-messages`, `openai-completions`, `google-generative-ai`, `google-vertex`); excluded on `copilot-sdk` and session-routed OpenAI `prompt_cache_key` APIs after empirical measurement showed regressions there.
- **Measured impact (live Radiance `S2`):**
  - Cache read ratio: `89.9% -> 94.0%` (`+4.1 pp`).
  - Uncached prefill: `45,779 -> 20,537` tokens (`-55.1%`).
  - TTFT p95: `2,344ms -> 479ms` (`4.9x` faster).
  - Telemetry: `0` cold calls and `0` unknown calls.

---

## Final Integrated 3x Fixture Scoreboard (`67a8db6e9e`) vs Phase 0 Baseline (`f840a0ef4c`)

| Metric | Phase 0 Baseline (`f840a0ef4c`) | Sprint End (`67a8db6e9e`) | Delta |
| --- | ---: | ---: | ---: |
| Total Re-Prefilled Tokens (median sum, 30 cells) | `147,060` | `126,404` | `-20,656` |
| Total Break USD (median sum, 30 cells) | `$0.2204` | `$0.2040` | `-$0.0164` |
| Cumulative 90-run Spend | `$17.7062` | `$17.3527` | `-$0.3535` |
| Oracle Pass Rate | `90/90` (`100.0%`) | `90/90` (`100.0%`) | `0` |

Key scenario highlights on the integrated 3x fixture scoreboard:

- Every non-forced scenario (`S1`, `S2`, `S3`, `S5`, `S7`, `S9`, `S10`) now records `0` re-prefilled tokens across all three mock routes (`anthropic-mock`, `openai-mock`, `llamacpp-mock`).
- `S9` worker re-prefill dropped to zero on all three routes: `3,136 -> 0` on Anthropic, `14,614 -> 0` on llama.cpp, and `1,532 -> 0` on OpenAI.
- `S2` cache read ratio improved by `+2.9 pp` on both Anthropic and llama.cpp mocks.

---

## Live P0 Verification (`03fadda879`, 2026-12-17)

Live P0 runs at commit `03fadda879` verified end-to-end prefix-cache behavior on `anthropic-max/claude-haiku-5-5:low` and `openai-codex/gpt-6.1-sol`.

### `anthropic-max/claude-haiku-5-5:low` (`S1, S2, S7`)

- **Aggregate:** `3/3` oracles passed, `$0.0420` total spend, `$0.0000` break USD, `94.8%` mean cache read, `178` total re-prefilled tokens across `1.79M` prompt tokens.
- **Wire parity:** Confirmed full Messages API parity on Claude Pro/Max OAuth (`cache_read_input_tokens` and `cache_creation_input_tokens` reported cleanly, 4-breakpoint budget accepted, hyphenated wire model id `claude-haiku-5-5`, and working cross-turn plus cache-preserving-fork reuse).

| Scenario | Oracle | Cache Read % | Re-Prefilled Tokens | Break USD | TTFT p50 | TTFT p95 | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| S1 | 1/1 | 95.1% | 72 | $0.0000 | 738ms | 2,056ms | Cross-turn reuse |
| S2 | 1/1 | 94.1% | 82 (`26M/56W`) | $0.0000 | 1,480ms | 3,461ms | Cache-preserving worker fork |
| S7 | 1/1 | 95.0% | 24 | $0.0000 | 729ms | 2,514ms | `0` cold calls |
| **Total / Mean** | **3/3** | **94.8%** | **178** | **$0.0000** | - | - | `$0.0420` total spend across `1.79M` prompt tokens |

### `openai-codex/gpt-6.1-sol` (Run 1 `S1, S2, S7` and Run 2 `S1, S2`)

- **Granularity and Turn 1 reuse:** Confirmed `128`-token cache-read reporting granularity (`4,480`, `10,240`, `12,544`, `14,592`, `14,720`) and install-wide pinned-head hits on Turn 1 (`10,240` tokens on main, `4,480` tokens on `9/9` workers via `573e32da44`).
- **Research journals (Run 2):** Wire journals on `S1, S2` isolated remaining re-prefill to provider-side replica bounce and async KV write lag on reused WebSocket `continuation: "delta"` streams (same socket, same `prompt_cache_key`, identical 2-item delta frames).

| Run | Scope | Oracle | Cache Read % | Re-Prefilled Tokens | Break USD | Breakdown / Notes |
| --- | --- | --- | ---: | ---: | ---: | --- |
| Run 1 | `S1, S2, S7` | 3/3 | 86.7% (mean) | 115,527 | $0.2195 | Baseline live P0 pass |
| Run 2 (journals) | `S1` | 1/1 | 96.0% | 17,629 | - | Held at `10,240` across calls 1–3 before jumping to `12,544` on call 4 |
| Run 2 (journals) | `S2` | 1/1 | 87.4% | 47,849 | - | WS delta replica bounce (`14,592 -> 4,480 -> 14,720`) on identical 2-item deltas |
| **Run 2 Total / Mean** | **`S1, S2`** | **2/2** | **91.7%** | **65,478** | **$0.1244** | Same WebSocket and `prompt_cache_key` verified in journals |

---

## Next-Sprint Open Questions and Provider-Side Limits

1. **Copilot SDK live worker session cloning:** Investigate `leafForkSource` on `copilot-sdk` so forked workers can clone a live parent session rather than starting a fresh SDK session (which currently excludes `copilot-sdk` from cache-preserving subagent forks).
2. **OpenAI `prompt_cache_key` cross-worker sharing:** Explore routing strategies that share cached prefixes across sibling workers on `openai-responses` and `openai-codex-responses` without triggering OpenAI's ~15 RPM/key thrashing or WebSocket session collisions.
3. **OpenAI Codex provider-side WebSocket delta replica bounce and async KV write lag:** Research journals from live `openai-codex/gpt-6.1-sol` runs (`03fadda879`) proved that reused WebSocket `continuation: "delta"` streams with the same socket and `prompt_cache_key` can temporarily drop cached reads from `14,592` back to the `4,480` pinned head on one call before recovering to `14,720` on the next call (on identical 2-item deltas), or hold at `10,240` across the first 3 calls before jumping to `12,544` on call 4. This is a server-side routing or async KV commit limit outside PanCode's wire control.
4. **Anthropic `S4` stateless-head `cacheWrite` accounting:** Follow up on `S4` side-role and compaction-head `cacheWrite` accounting on Anthropic Messages (`8,981` side-role tokens in the fixture baseline).

---

## Iteration Entry Template (Phase 1+ Lanes)

Copy this template for each Phase 1+ optimization iteration (and for each live-route baseline entry before optimizing a provider lane).

~~~~markdown
## Entry <N>: <Short Imperative Title> (<git-sha>, <YYYY-MM-DD>)

- **Lane / Tier:** `<P0|P1|P2|cross-provider>` (`<lane-name>`)
- **Mode & Scale:** `<fixture|live>` | `<quick|full>` | `runs=<N>`
- **Target Route & Scenario:** `<connection/model>` | `<S1..S10 or all>`
- **Commit SHA:** `<short-or-full-sha>` (base: `<baseline-sha>`)

### Hypothesis

State the suspected prefix-invalidation mechanism, the exact code path responsible, and the expected effect on `rePrefilledTokens` and `breakUsd`.

### Change

Summarize the exact files changed and the wire or context-layout adjustment made.

### Reproducible Command

```bash
node --import tsx scripts/evals/prefix-cache-bench/run.ts \
  --mode <fixture|live> \
  --route <connection/model> \
  --scenarios <S...> \
  --runs <N> \
  --scale <quick|full> \
  --out <scratch>/<run-label>
```

### Before / After with Spread & Noise Band

| Metric | Baseline Median (IQR / Spread / Band) | Candidate Median (IQR / Spread / Band) | Delta | Status |
| --- | --- | --- | --- | --- |
| `rePrefilledTokens` (M/W/S/Tot) | `<before>` | `<after>` | `<delta>` | `<improved|within-band|regressed>` |
| `breakUsd` | `$<before>` | `$<after>` | `<delta>` | `<improved|within-band|regressed>` |
| `cacheReadRatio` | `<before>%` | `<after>%` | `<delta> pp` | `<improved|within-band|regressed>` |
| `TTFT p50 / p95` | `<before> ms` | `<after> ms` | `<delta> ms` | `<improved|within-band|regressed|n/a>` |
| Oracle Pass Rate | `<passed>/<exec>` | `<passed>/<exec>` | `<delta>` | `<pass|fail>` |

- **`--compare` verdict:** `<KEEP|REVERT|INCONCLUSIVE>` (exit code `<0|1|2>`)
- **Divergence / Telemetry Notes:** Record top divergent sections, unknown-verdict changes, and any incomplete-telemetry warnings.

### Spend

- **Run Spend:** `$<settled-usd>` (or `unpriced / seat-billed: <route>`)
- **Cumulative Lane Spend:** `$<total-usd>` / cap `$<cap-usd>`

### Decision

- **Verdict:** `<KEEP|REVERT>`
- **Consecutive non-KEEP count on this route:** `<0|1|2|3 (plateau reached)>`
- **Rationale:** One or two sentences citing the `--compare` result, guardrail status, and tests run.

### Reviewer & Red-Team Sign-off

- **Reviewer:** `<seat/run-id>` | `<pass|fail>` | `<one-line note>`
- **Red-Team:** `<seat/run-id>` | `<pass|fail|n/a>` | `<one-line note>`
~~~~
