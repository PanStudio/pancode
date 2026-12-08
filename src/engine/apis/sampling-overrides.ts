// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { runOverrides } from "../../core/run-overrides.js";
import type { RouteSamplingSpec } from "../../domains/providers/types/capability-flags.js";
import type { LocalModelQuirks, SamplingProfile } from "../../domains/providers/types/local-model-quirks.js";

/** Runtimes whose OpenAI-compatible surface accepts llama-style sampler extensions (top_k, min_p, repeat_penalty). */
const EXTENDED_SAMPLER_RUNTIMES: ReadonlySet<string> = new Set(["llamacpp", "ollama", "vllm", "sglang", "lemonade"]);

export function pickSamplingProfile(
	quirks: LocalModelQuirks | undefined,
	thinkingActive: boolean,
): SamplingProfile | undefined {
	const sampling = quirks?.sampling;
	return mergeSamplingOverride(thinkingActive ? (sampling?.thinking ?? sampling?.instruct) : sampling?.instruct);
}

/** Pi passes these keys through; native Ollama uses the same sampler names as llama.cpp. */
export function samplingParamsFromProfile(profile: SamplingProfile, runtimeId: string): Record<string, number> {
	const repeatPenaltyKey = runtimeId === "vllm" || runtimeId === "sglang" ? "repetition_penalty" : "repeat_penalty";
	const allowExtended = EXTENDED_SAMPLER_RUNTIMES.has(runtimeId);
	return {
		...(profile.topP !== undefined ? { top_p: profile.topP } : {}),
		...(allowExtended && profile.topK !== undefined ? { top_k: profile.topK } : {}),
		...(allowExtended && profile.minP !== undefined ? { min_p: profile.minP } : {}),
		...(allowExtended && profile.repeatPenalty !== undefined ? { [repeatPenaltyKey]: profile.repeatPenalty } : {}),
		...(profile.presencePenalty !== undefined ? { presence_penalty: profile.presencePenalty } : {}),
		...(profile.frequencyPenalty !== undefined ? { frequency_penalty: profile.frequencyPenalty } : {}),
	};
}

/**
 * Compute only the sampling overrides that differ from the route's actual served
 * defaults (or come from explicit role/run overrides). Avoids overwriting served
 * defaults on every request when a route already serves its recommended sampler.
 */
export function samplingOverridesOverDefaults(input: {
	target: SamplingProfile | undefined;
	baseline?: SamplingProfile | undefined;
	servedDefaults: RouteSamplingSpec | undefined;
	roleOverride?: SamplingProfile | undefined;
	controlRuntime: string;
	explicitRunOverride?: SamplingProfile | undefined;
}): { temperature?: number; samplingParams: Record<string, number> } {
	const runOverride = input.explicitRunOverride ?? runSamplingOverrides();
	const effective: SamplingProfile = {
		...(input.target ?? {}),
		...(input.roleOverride ?? {}),
		...(runOverride ?? {}),
	};
	const defaults = input.servedDefaults ?? input.baseline;
	const hasExplicitModeDelta = input.servedDefaults !== undefined || input.baseline !== undefined;
	const diff: SamplingProfile = {};
	const keys = ["temperature", "topP", "topK", "minP", "repeatPenalty", "presencePenalty", "frequencyPenalty"] as const;
	for (const key of keys) {
		const value = effective[key];
		if (value === undefined) continue;
		const isExplicitOverride = input.roleOverride?.[key] !== undefined || runOverride?.[key] !== undefined;
		if (isExplicitOverride) {
			diff[key] = value;
			continue;
		}
		// Never overwrite served defaults when no explicit role override or
		// known served-default/mode delta applies.
		if (!hasExplicitModeDelta) continue;
		if (defaults !== undefined && defaults[key] === value) continue;
		diff[key] = value;
	}
	return {
		...(diff.temperature !== undefined ? { temperature: diff.temperature } : {}),
		samplingParams: samplingParamsFromProfile(diff, input.controlRuntime),
	};
}

function numberField(record: Record<string, number | undefined>, key: keyof SamplingProfile): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Narrow the run-scoped sampling override (core/run-overrides.ts) to the
 * sampling keys the API layers understand. Unknown keys are dropped.
 */
function runSamplingOverrides(env: NodeJS.ProcessEnv = process.env): SamplingProfile | undefined {
	const sampling = runOverrides(env).sampling;
	if (!sampling) return undefined;
	const out: SamplingProfile = {};
	for (const key of [
		"temperature",
		"topP",
		"topK",
		"minP",
		"repeatPenalty",
		"presencePenalty",
		"frequencyPenalty",
	] as const) {
		const value = numberField(sampling, key);
		if (value !== undefined) out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function mergeSamplingOverride(
	profile: SamplingProfile | undefined,
	override: SamplingProfile | undefined = runSamplingOverrides(),
): SamplingProfile | undefined {
	if (!override) return profile;
	return { ...(profile ?? {}), ...override };
}
