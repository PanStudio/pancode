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
