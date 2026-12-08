// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Per-route reasoning capability record and data-driven intent translator for
 * OpenAI-compatible providers and gateways.
 *
 * Intersects three independent sources of truth:
 * 1. Transport control dialect (`thinkingControlRuntime ?? runtimeId` and
 *    `allowedOpenAIParams`), which decides which wire keys reach the backend.
 * 2. Fetched or cached route `model_info` (and any explicit cached doctor probe
 *    evidence), which declares what the served route actually supports.
 * 3. Model family/template overrides (`LocalModelQuirks`), which describe
 *    model-specific effort spellings, token budgets, and template kwargs.
 *
 * No route names, hosts, IPs, or credentials appear here. One canonical
 * `off | low | medium | high | max` intent (plus PanCode's `minimal`/`xhigh`
 * aliases) translates through data; ignored parameters are omitted rather than
 * sent, and an unattainable `off` request is never presented as obeyed.
 */

import { thinkingBudgetFromMap, thinkingEffortFromMap } from "./thinking-control-policy.js";
import {
	type CapabilityFlags,
	type OutputLimitSource,
	type ReasoningOffReachable,
	type RouteSamplingSpec,
	THINKING_LEVELS,
	type ThinkingLevel,
	type ToolCallArgumentsFormat,
} from "./types/capability-flags.js";
import type { LocalModelQuirks, ThinkingMechanism } from "./types/local-model-quirks.js";

export type CanonicalReasoningIntent = "off" | "low" | "medium" | "high" | "max";

export type RouteBudgetEnforcement = "enforced" | "informational" | "none";

export interface RouteProbeEvidence {
	/** Positive observation of reasoning tokens or reasoning fields on this route. */
	reasoningObserved?: true | null;
	/** Measured off-control reachability from paired doctor probe. */
	offReachable?: ReasoningOffReachable;
	/** Reasoning field name observed on the wire, if any. */
	reasoningField?: "reasoning_content" | "reasoning" | "reasoning_text" | null;
	/** Verified off control spelling when `offReachable === "supported"`. */
	workingOffControl?: "enable_thinking_false" | "reasoning_effort_none" | "reasoning_effort_off" | null;
	/** Explicit wire parameters rejected with HTTP 400/422 during probing. */
	rejectedParams?: ReadonlyArray<string>;
	/** Explicit effort spellings rejected with HTTP 400/422 during probing. */
	rejectedEfforts?: ReadonlyArray<string>;
}

export interface RouteReasoningCapabilityRecord {
	runtimeId: string;
	controlRuntime: string;
	supportsReasoning: boolean;
	mechanism: ThinkingMechanism;
	/** Whether the route has a boolean on/off toggle (e.g. `enable_thinking` or binary effort). */
	booleanToggle: boolean;
	/** Discrete levels supported by this route, ordered weakest to strongest. */
	effortEnum: ReadonlyArray<ThinkingLevel>;
	/** Whether numeric effort / thinking budget is supported. */
	numericEffort: boolean;
	tokenBudget: {
		supported: boolean;
		enforcement: RouteBudgetEnforcement;
		cap?: number;
	};
	/** True off vs unattainable (always reasons) vs unknown. */
	offReachable: ReasoningOffReachable;
	defaultLevel?: ThinkingLevel;
	/** Whether `chat_template_kwargs` reaches the served template on this transport. */
	chatTemplateKwargsAllowed: boolean;
	/** Whether `reasoning_effort` reaches the served backend on this transport. */
	reasoningEffortAllowed: boolean;
	/** Gateway-declared allowed OpenAI parameters when published. */
	allowedOpenAIParams?: ReadonlyArray<string>;
	/** Whether the route/template supports `preserve_thinking` replay. */
	preserveThinking: boolean;
	/** How tool call arguments travel on this route (`json-string` default vs `object`). */
	toolCallArgumentsFormat: ToolCallArgumentsFormat;
	outputLimit: {
		contextWindow: number;
		maxOutputTokens?: number;
		source: OutputLimitSource;
		sharedContextConstraint: boolean;
	};
	sampling: {
		servedDefaults?: RouteSamplingSpec;
		recommendedThinking?: RouteSamplingSpec;
		recommendedInstruct?: RouteSamplingSpec;
	};
	probeEvidence?: RouteProbeEvidence;
}

export interface TranslatedReasoningIntent {
	requestedIntent: CanonicalReasoningIntent;
	requestedLevel: ThinkingLevel;
	effectiveLevel: ThinkingLevel;
	thinkingActive: boolean;
	/** False when the requested intent (e.g. `off` on an always-reasoning route) could not be honored. */
	obeyed: boolean;
	offReachable: ReasoningOffReachable;
	/** True when the caller must leave reasoning headroom inside `max_tokens` to preserve answer space. */
	needsAnswerHeadroom: boolean;
	wire: {
		reasoningEffort?: string;
		chatTemplateKwargs?: Record<string, boolean | string | number>;
		allowedOpenAIParams?: string[];
		budgetTokens?: number;
	};
	/** Parameters deliberately omitted because the route transport or template ignores/rejects them. */
	omittedParameters: string[];
	notice: string;
}

export interface RouteReasoningOffTranslation {
	bodyFields: Record<string, unknown>;
	offReachable: ReasoningOffReachable;
	obeyed: boolean;
	needsAnswerHeadroom: boolean;
	omittedParameters: string[];
}

/** Runtimes whose OpenAI-compatible surface drops `chat_template_kwargs` and reads only `reasoning_effort`. */
const EFFORT_ONLY_CONTROL_RUNTIMES: ReadonlySet<string> = new Set(["lmstudio", "flm"]);

/** Runtimes whose OpenAI-compatible surface forwards `chat_template_kwargs` to a Jinja template. */
const TEMPLATE_KWARGS_CONTROL_RUNTIMES: ReadonlySet<string> = new Set([
	"llamacpp",
	"vllm",
	"sglang",
	"lemonade",
	"litellm",
	"openai-compat",
]);

function canonicalIntentOf(level: ThinkingLevel): CanonicalReasoningIntent {
	switch (level) {
		case "off":
			return "off";
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		case "xhigh":
		case "max":
			return "max";
	}
}

function controlRuntimeFor(runtimeId: string, capabilities: CapabilityFlags): string {
	return capabilities.thinkingControlRuntime ?? runtimeId;
}

function resolveChatTemplateKwargsAllowed(
	controlRuntime: string,
	capabilities: CapabilityFlags,
	chatTemplateKwargsUnsupported?: boolean,
	probe?: RouteProbeEvidence,
): boolean {
	if (chatTemplateKwargsUnsupported === true) return false;
	if (probe?.rejectedParams?.includes("chat_template_kwargs")) return false;
	if (EFFORT_ONLY_CONTROL_RUNTIMES.has(controlRuntime)) return false;
	if (capabilities.chatTemplateKwargsAllowed !== undefined) return capabilities.chatTemplateKwargsAllowed;
	return TEMPLATE_KWARGS_CONTROL_RUNTIMES.has(controlRuntime);
}

function resolveReasoningEffortAllowed(
	controlRuntime: string,
	capabilities: CapabilityFlags,
	probe?: RouteProbeEvidence,
): boolean {
	if (probe?.rejectedParams?.includes("reasoning_effort")) return false;
	const allowed = capabilities.allowedOpenAIParams;
	if (allowed !== undefined && allowed.length > 0) {
		return allowed.includes("reasoning_effort");
	}
	if (EFFORT_ONLY_CONTROL_RUNTIMES.has(controlRuntime)) return true;
	return controlRuntime !== "ollama";
}

function resolveOffReachable(input: {
	supportsReasoning: boolean;
	mechanism: ThinkingMechanism;
	harmony: boolean;
	supportedLevels: ReadonlyArray<ThinkingLevel>;
	capabilities: CapabilityFlags;
	quirks?: LocalModelQuirks;
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
	chatTemplateKwargsAllowed: boolean;
	reasoningEffortAllowed: boolean;
	probe?: RouteProbeEvidence;
}): ReasoningOffReachable {
	if (!input.supportsReasoning || input.mechanism === "none") return "supported";
	if (input.probe?.offReachable !== undefined && input.probe.offReachable !== "unknown") {
		return input.probe.offReachable;
	}
	if (input.capabilities.reasoningOffReachable !== undefined) {
		return input.capabilities.reasoningOffReachable;
	}
	if (input.mechanism === "always-on" || input.harmony) return "unattainable";
	if (input.thinkingLevelMap?.off === null && input.quirks?.thinking?.effortByLevel?.off === undefined) {
		return "unattainable";
	}
	if (input.quirks?.thinking?.effortByLevel?.off === null) return "unattainable";
	if (input.capabilities.reasoningLevels !== undefined && !input.capabilities.reasoningLevels.includes("off")) {
		return "unattainable";
	}
	if (!input.supportedLevels.includes("off")) return "unattainable";
	// Family explicitly specifies an off wire control and this transport can deliver it.
	if (
		input.quirks?.thinking?.effortByLevel?.off !== undefined &&
		input.quirks.thinking.effortByLevel.off !== null &&
		input.reasoningEffortAllowed
	) {
		return "supported";
	}
	if (input.thinkingLevelMap?.off !== undefined && input.thinkingLevelMap.off !== null && input.reasoningEffortAllowed) {
		return "supported";
	}
	if (input.mechanism === "on-off" && (input.chatTemplateKwargsAllowed || input.reasoningEffortAllowed)) {
		return "supported";
	}
	if (input.capabilities.thinkingFormat === "qwen-chat-template" && input.chatTemplateKwargsAllowed) {
		return "supported";
	}
	if (input.capabilities.reasoningLevels?.includes("off") && input.reasoningEffortAllowed) {
		return "supported";
	}
	return "unknown";
}

function resolveOutputLimit(capabilities: CapabilityFlags): RouteReasoningCapabilityRecord["outputLimit"] {
	const contextWindow = capabilities.contextWindow > 0 ? capabilities.contextWindow : 0;
	const source: OutputLimitSource =
		capabilities.outputLimitSource ??
		(capabilities.maxTokens > 0 && (contextWindow === 0 || capabilities.maxTokens < contextWindow)
			? "explicit"
			: contextWindow > 0
				? "shared-context-ceiling"
				: "unknown");
	const sharedContextConstraint =
		source === "shared-context-ceiling" || (contextWindow > 0 && capabilities.maxTokens >= contextWindow);
	return {
		contextWindow,
		...(capabilities.maxTokens > 0 && !sharedContextConstraint ? { maxOutputTokens: capabilities.maxTokens } : {}),
		source,
		sharedContextConstraint,
	};
}

function toSamplingSpec(spec: RouteSamplingSpec | undefined): RouteSamplingSpec | undefined {
	if (!spec) return undefined;
	return Object.keys(spec).length > 0 ? { ...spec } : undefined;
}

export function buildRouteReasoningCapabilityRecord(input: {
	runtimeId: string;
	apiFamily?: string | null;
	capabilities: CapabilityFlags;
	mechanism: ThinkingMechanism;
	supportedLevels: ReadonlyArray<ThinkingLevel>;
	budgetEnforcement: RouteBudgetEnforcement;
	harmony: boolean;
	quirks?: LocalModelQuirks;
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
	chatTemplateKwargsUnsupported?: boolean;
	probeEvidence?: RouteProbeEvidence;
}): RouteReasoningCapabilityRecord {
	const controlRuntime = controlRuntimeFor(input.runtimeId, input.capabilities);
	const supportsReasoning = input.capabilities.reasoning || input.probeEvidence?.reasoningObserved === true;
	const chatTemplateKwargsAllowed = resolveChatTemplateKwargsAllowed(
		controlRuntime,
		input.capabilities,
		input.chatTemplateKwargsUnsupported,
		input.probeEvidence,
	);
	const reasoningEffortAllowed = resolveReasoningEffortAllowed(controlRuntime, input.capabilities, input.probeEvidence);
	const offReachable = resolveOffReachable({
		supportsReasoning,
		mechanism: input.mechanism,
		harmony: input.harmony,
		supportedLevels: input.supportedLevels,
		capabilities: input.capabilities,
		...(input.quirks ? { quirks: input.quirks } : {}),
		...(input.thinkingLevelMap ? { thinkingLevelMap: input.thinkingLevelMap } : {}),
		chatTemplateKwargsAllowed,
		reasoningEffortAllowed,
		...(input.probeEvidence ? { probe: input.probeEvidence } : {}),
	});
	const effortMap =
		input.thinkingLevelMap || input.quirks?.thinking?.effortByLevel
			? { ...(input.thinkingLevelMap ?? {}), ...(input.quirks?.thinking?.effortByLevel ?? {}) }
			: undefined;
	const filteredLevels = effortMap
		? input.supportedLevels.filter((level) => effortMap[level] !== null)
		: [...input.supportedLevels];
	const effortEnum =
		offReachable === "unattainable" ? filteredLevels.filter((level) => level !== "off") : filteredLevels;
	const booleanToggle =
		supportsReasoning &&
		(input.mechanism === "on-off" ||
			(chatTemplateKwargsAllowed && input.capabilities.thinkingFormat === "qwen-chat-template") ||
			(EFFORT_ONLY_CONTROL_RUNTIMES.has(controlRuntime) && offReachable === "supported"));
	const budgetSupported =
		input.mechanism === "budget-tokens" ||
		input.capabilities.reasoningNumericEffort === true ||
		input.quirks?.thinking?.budgetByLevel !== undefined;
	const numericEffort = input.capabilities.reasoningNumericEffort === true || budgetSupported;
	const preserveThinking =
		input.capabilities.preserveThinking ??
		(chatTemplateKwargsAllowed && input.capabilities.thinkingFormat === "qwen-chat-template" && supportsReasoning);
	const recommendedThinking = toSamplingSpec(
		input.capabilities.recommendedSampling?.thinking ?? input.quirks?.sampling?.thinking,
	);
	const recommendedInstruct = toSamplingSpec(
		input.capabilities.recommendedSampling?.instruct ?? input.quirks?.sampling?.instruct,
	);
	const servedDefaults = toSamplingSpec(input.capabilities.servedSamplingDefaults);

	return {
		runtimeId: input.runtimeId,
		controlRuntime,
		supportsReasoning,
		mechanism: input.mechanism,
		booleanToggle,
		effortEnum: effortEnum.length > 0 ? effortEnum : input.supportedLevels,
		numericEffort,
		tokenBudget: {
			supported: budgetSupported,
			enforcement: input.budgetEnforcement,
			...(input.capabilities.reasoningBudgetCap !== undefined ? { cap: input.capabilities.reasoningBudgetCap } : {}),
		},
		offReachable,
		...(input.capabilities.reasoningDefaultLevel !== undefined
			? { defaultLevel: input.capabilities.reasoningDefaultLevel }
			: {}),
		chatTemplateKwargsAllowed,
		reasoningEffortAllowed,
		...(input.capabilities.allowedOpenAIParams !== undefined
			? { allowedOpenAIParams: [...input.capabilities.allowedOpenAIParams] }
			: {}),
		preserveThinking,
		toolCallArgumentsFormat: input.capabilities.toolCallArgumentsFormat ?? "json-string",
		outputLimit: resolveOutputLimit(input.capabilities),
		sampling: {
			...(servedDefaults ? { servedDefaults } : {}),
			...(recommendedThinking ? { recommendedThinking } : {}),
			...(recommendedInstruct ? { recommendedInstruct } : {}),
		},
		...(input.probeEvidence ? { probeEvidence: input.probeEvidence } : {}),
	};
}

function nearestSupportedLevel(
	requested: ThinkingLevel,
	supported: ReadonlyArray<ThinkingLevel>,
	defaultLevel?: ThinkingLevel,
): ThinkingLevel {
	if (supported.includes(requested)) return requested;
	if (requested === "off") {
		if (defaultLevel !== undefined && defaultLevel !== "off" && supported.includes(defaultLevel)) return defaultLevel;
		return supported.find((level) => level !== "off") ?? supported[0] ?? "low";
	}
	if (requested === "max" && supported.includes("xhigh")) return "xhigh";
	if (requested === "high" && supported.includes("xhigh") && !supported.includes("high")) {
		return "xhigh";
	}
	if ((requested === "max" || requested === "xhigh") && supported.includes("high")) return "high";
	const nonOff = supported.filter((level) => level !== "off");
	const first = nonOff[0];
	if (first === undefined) return supported[0] ?? "off";
	const targetRank = THINKING_LEVELS.indexOf(requested);
	let best = first;
	for (const candidate of nonOff) {
		if (
			Math.abs(THINKING_LEVELS.indexOf(candidate) - targetRank) < Math.abs(THINKING_LEVELS.indexOf(best) - targetRank)
		) {
			best = candidate;
		}
	}
	return best;
}

function familyKwargsForLevel(
	quirks: LocalModelQuirks | undefined,
	effectiveLevel: ThinkingLevel,
): Record<string, boolean | string | number> {
	const block = quirks?.chatTemplateKwargs ?? quirks?.thinking?.chatTemplateKwargs;
	if (!block) return {};
	const out: Record<string, boolean | string | number> = {};
	if (block.static) {
		for (const [k, v] of Object.entries(block.static)) out[k] = v;
	}
	if (block.byLevel) {
		// Read only the route-clamped effective level so an unsupported requested
		// level (such as xhigh on a route ending at high, or unattainable off)
		// cannot leak into chat_template_kwargs.
		const value = block.byLevel.values[effectiveLevel];
		if (value !== undefined) out[block.byLevel.key] = value;
	}
	return out;
}

/**
 * Translate one thinking intent (`off | low | medium | high | max` or `ThinkingLevel`)
 * through the route capability record into the exact wire parameters that this
 * transport and template actually honor. Ignored or rejected parameters are
 * listed in `omittedParameters` and never emitted in `wire`.
 */
export function translateReasoningIntent(
	record: RouteReasoningCapabilityRecord,
	requestedLevel: ThinkingLevel,
	quirks?: LocalModelQuirks,
	options?: {
		harmony?: boolean;
		thinkingFormat?: string;
		effortByLevel?: Partial<Record<ThinkingLevel, string | null>>;
	},
): TranslatedReasoningIntent {
	const requestedIntent = canonicalIntentOf(requestedLevel);
	const omittedParameters: string[] = [];
	const wire: TranslatedReasoningIntent["wire"] = {};

	if (!record.supportsReasoning || record.mechanism === "none") {
		return {
			requestedIntent,
			requestedLevel,
			effectiveLevel: "off",
			thinkingActive: false,
			obeyed: requestedLevel === "off",
			offReachable: "supported",
			needsAnswerHeadroom: false,
			wire,
			omittedParameters: requestedLevel !== "off" ? ["reasoning_effort", "chat_template_kwargs"] : [],
			notice: requestedLevel === "off" ? "" : "route does not support reasoning; thinking intent ignored",
		};
	}

	const rejectedEfforts = new Set(record.probeEvidence?.rejectedEfforts ?? []);
	const effortMap = options?.effortByLevel ?? quirks?.thinking?.effortByLevel;
	const harmony = options?.harmony === true;
	const effectiveLevel = nearestSupportedLevel(requestedLevel, record.effortEnum, record.defaultLevel);
	const thinkingActive =
		effectiveLevel !== "off" || (requestedLevel === "off" && record.offReachable === "unattainable");
	const effortOnly = EFFORT_ONLY_CONTROL_RUNTIMES.has(record.controlRuntime);

	// 1. chat_template_kwargs (only when transport supports them)
	const templateKwargs: Record<string, boolean | string | number> = {};
	const familyKwargs = familyKwargsForLevel(quirks, effectiveLevel);
	if (record.chatTemplateKwargsAllowed) {
		Object.assign(templateKwargs, familyKwargs);
		if (record.preserveThinking && thinkingActive) {
			templateKwargs.preserve_thinking = true;
		}
		if (requestedLevel === "off") {
			if (record.offReachable === "unattainable") {
				// Never send enable_thinking:false or true when off is proven unattainable.
				delete templateKwargs.enable_thinking;
				omittedParameters.push("chat_template_kwargs.enable_thinking");
			} else if (record.booleanToggle || record.mechanism === "effort-levels" || record.mechanism === "on-off") {
				templateKwargs.enable_thinking = false;
			}
		} else if (
			thinkingActive &&
			record.mechanism !== "always-on" &&
			(record.mechanism === "on-off" || options?.thinkingFormat === "qwen-chat-template")
		) {
			templateKwargs.enable_thinking = true;
		} else if (record.mechanism === "always-on") {
			delete templateKwargs.enable_thinking;
			omittedParameters.push("chat_template_kwargs.enable_thinking");
		}
	} else if (Object.keys(familyKwargs).length > 0 || record.mechanism === "on-off" || record.preserveThinking) {
		omittedParameters.push("chat_template_kwargs");
	}

	// 2. reasoning_effort (only when transport allows it and the spelling is not ignored/rejected)
	let resolvedEffort: string | undefined;
	if (record.mechanism === "always-on") {
		omittedParameters.push("reasoning_effort");
	} else if (harmony) {
		resolvedEffort =
			effectiveLevel === "high" || effectiveLevel === "xhigh" || effectiveLevel === "max"
				? "high"
				: effectiveLevel === "medium"
					? "medium"
					: "low";
	} else if (requestedLevel === "off") {
		if (record.offReachable === "unattainable") {
			// Off cannot silence this route; send the minimum supported effort if effort-levels, never an ignored "none".
			resolvedEffort = thinkingEffortFromMap(effortMap, effectiveLevel);
			omittedParameters.push("reasoning_effort:none");
		} else if (record.probeEvidence?.workingOffControl === "reasoning_effort_off") {
			resolvedEffort = "off";
		} else if (record.probeEvidence?.workingOffControl === "reasoning_effort_none") {
			resolvedEffort = "none";
		} else {
			const explicitOff = thinkingEffortFromMap(effortMap, "off");
			if (explicitOff !== undefined) {
				resolvedEffort = explicitOff;
			} else if (record.probeEvidence?.workingOffControl !== "enable_thinking_false" && effortOnly) {
				resolvedEffort = "none";
			}
		}
	} else if (record.mechanism === "effort-levels") {
		const mapped = thinkingEffortFromMap(effortMap, effectiveLevel);
		resolvedEffort =
			mapped ??
			(effectiveLevel === "minimal"
				? options?.thinkingFormat === "anthropic-extended" || !record.effortEnum.includes("minimal")
					? "low"
					: "minimal"
				: effectiveLevel === "max"
					? options?.thinkingFormat === "anthropic-extended" || !record.effortEnum.includes("max")
						? "high"
						: "max"
					: effectiveLevel);
	} else if (record.mechanism === "on-off" && effortOnly) {
		resolvedEffort = "low";
	}

	// Enforce rejected efforts at final emission across all dialects (including Harmony) and both wire fields.
	if (resolvedEffort !== undefined) {
		if (rejectedEfforts.has(resolvedEffort)) {
			const omitTag = requestedLevel === "off" && resolvedEffort === "none" ? "reasoning_effort:none" : "reasoning_effort";
			if (!omittedParameters.includes(omitTag)) omittedParameters.push(omitTag);
			if (
				harmony &&
				record.chatTemplateKwargsAllowed &&
				!omittedParameters.includes("chat_template_kwargs.reasoning_effort")
			) {
				omittedParameters.push("chat_template_kwargs.reasoning_effort");
			}
		} else if (record.reasoningEffortAllowed) {
			wire.reasoningEffort = resolvedEffort;
			if (record.runtimeId === "litellm") {
				wire.allowedOpenAIParams = ["reasoning_effort"];
			}
			if (harmony && record.chatTemplateKwargsAllowed) {
				templateKwargs.reasoning_effort = resolvedEffort;
			}
		} else {
			if (!omittedParameters.includes("reasoning_effort")) omittedParameters.push("reasoning_effort");
		}
	}

	// 3. Token budget (only when enforced on this transport)
	if (thinkingActive && record.tokenBudget.supported && record.tokenBudget.enforcement === "enforced") {
		const rawBudget = thinkingBudgetFromMap(quirks?.thinking?.budgetByLevel, effectiveLevel);
		if (rawBudget !== undefined) {
			wire.budgetTokens = record.tokenBudget.cap !== undefined ? Math.min(rawBudget, record.tokenBudget.cap) : rawBudget;
		}
	}

	if (record.chatTemplateKwargsAllowed) {
		if (typeof templateKwargs.reasoning_effort === "string" && rejectedEfforts.has(templateKwargs.reasoning_effort)) {
			delete templateKwargs.reasoning_effort;
			if (!omittedParameters.includes("chat_template_kwargs.reasoning_effort")) {
				omittedParameters.push("chat_template_kwargs.reasoning_effort");
			}
		}
		if (Object.keys(templateKwargs).length > 0) {
			wire.chatTemplateKwargs = templateKwargs;
		}
	}

	const obeyed =
		requestedLevel === "off"
			? record.offReachable === "supported" && !thinkingActive
			: record.mechanism !== "always-on" &&
				canonicalIntentOf(effectiveLevel) === requestedIntent &&
				(wire.reasoningEffort !== undefined || wire.chatTemplateKwargs !== undefined || wire.budgetTokens !== undefined);

	const needsAnswerHeadroom = thinkingActive || (requestedLevel === "off" && record.offReachable !== "supported");

	let notice = "";
	if (requestedLevel === "off" && record.offReachable === "unattainable") {
		notice = `Thinking off is unattainable on this route; running at ${effectiveLevel} and reserving answer room.`;
	} else if (requestedLevel === "off" && record.offReachable === "unknown") {
		notice = "Whether thinking off disables reasoning on this route is unverified; reserving answer room.";
	} else if (effectiveLevel !== requestedLevel) {
		notice = `Requested thinking ${requestedLevel} maps to ${effectiveLevel} on this route.`;
	}

	return {
		requestedIntent,
		requestedLevel,
		effectiveLevel,
		thinkingActive,
		obeyed,
		offReachable: record.offReachable,
		needsAnswerHeadroom,
		wire,
		omittedParameters,
		notice,
	};
}

/**
 * Translate a "thinking off" request for non-streaming / side-channel OpenAI-compatible
 * callers (System One, doctor probes, structured classifiers). Replaces blind
 * per-runtime tables when route capability metadata is available, while preserving
 * dual-dialect fallback only on ambiguous multi-backend proxies whose upstream
 * control dialect was not declared.
 */
export function translateThinkingOffForRoute(input: {
	runtimeId: string;
	capabilities?: Partial<CapabilityFlags> | null;
	quirks?: LocalModelQuirks;
	probeEvidence?: RouteProbeEvidence;
}): RouteReasoningOffTranslation {
	const controlRuntime = input.capabilities?.thinkingControlRuntime ?? input.runtimeId;
	const omittedParameters: string[] = [];

	// DeepSeek uses its own native thinking toggle spelling.
	if (input.runtimeId === "deepseek") {
		return {
			bodyFields: { thinking: { type: "disabled" } },
			offReachable: input.capabilities?.reasoningOffReachable ?? "supported",
			obeyed: true,
			needsAnswerHeadroom: false,
			omittedParameters,
		};
	}

	const caps: CapabilityFlags = {
		chat: true,
		tools: input.capabilities?.tools ?? true,
		reasoning: input.capabilities?.reasoning ?? true,
		vision: input.capabilities?.vision ?? false,
		audio: false,
		embeddings: false,
		rerank: false,
		fim: false,
		contextWindow: input.capabilities?.contextWindow ?? 0,
		maxTokens: input.capabilities?.maxTokens ?? 0,
		...(input.capabilities ?? {}),
	};

	const mechanism: ThinkingMechanism =
		!caps.reasoning && input.probeEvidence?.reasoningObserved !== true
			? "none"
			: (input.quirks?.thinking?.mechanism ??
				(caps.reasoningOffReachable === "unattainable" || input.probeEvidence?.offReachable === "unattainable"
					? "always-on"
					: "on-off"));

	// When a multi-backend proxy (lemonade, litellm, openai-compat) has NO declared
	// thinkingControlRuntime and NO probe evidence, keep the dual-spelling fallback
	// only if reasoning is not known to be off/unattainable.
	const ambiguousProxy =
		(input.runtimeId === "lemonade" || input.runtimeId === "litellm" || input.runtimeId === "openai-compat") &&
		input.capabilities?.thinkingControlRuntime === undefined &&
		input.probeEvidence?.workingOffControl === undefined &&
		input.probeEvidence?.offReachable === undefined &&
		(input.probeEvidence?.rejectedEfforts?.length ?? 0) === 0 &&
		input.quirks?.thinking?.effortByLevel?.off === undefined;

	if (ambiguousProxy && mechanism !== "none" && mechanism !== "always-on") {
		const bodyFields: Record<string, unknown> = {
			reasoning_effort: "none",
			chat_template_kwargs: { enable_thinking: false },
			...(input.runtimeId === "litellm" ? { allowed_openai_params: ["reasoning_effort"] } : {}),
		};
		return {
			bodyFields,
			offReachable: "unknown",
			obeyed: false,
			needsAnswerHeadroom: true,
			omittedParameters,
		};
	}

	const record = buildRouteReasoningCapabilityRecord({
		runtimeId: input.runtimeId,
		capabilities: caps,
		mechanism,
		supportedLevels:
			caps.reasoningLevels ?? (mechanism === "always-on" ? ["high"] : mechanism === "none" ? ["off"] : ["off", "low"]),
		budgetEnforcement: "none",
		harmony: caps.thinkingFormat === "harmony",
		...(input.quirks ? { quirks: input.quirks } : {}),
		...(input.probeEvidence ? { probeEvidence: input.probeEvidence } : {}),
	});

	// If controlRuntime is llamacpp/vllm/sglang with no explicit off effort, send only enable_thinking:false.
	const translated = translateReasoningIntent(record, "off", input.quirks, {
		harmony: caps.thinkingFormat === "harmony",
		...(caps.thinkingFormat ? { thinkingFormat: caps.thinkingFormat } : {}),
	});

	const bodyFields: Record<string, unknown> = {};
	if (translated.wire.reasoningEffort !== undefined) {
		bodyFields.reasoning_effort = translated.wire.reasoningEffort;
		if (translated.wire.allowedOpenAIParams) {
			bodyFields.allowed_openai_params = translated.wire.allowedOpenAIParams;
		}
	}
	if (translated.wire.chatTemplateKwargs !== undefined) {
		bodyFields.chat_template_kwargs = translated.wire.chatTemplateKwargs;
	}
	if (EFFORT_ONLY_CONTROL_RUNTIMES.has(controlRuntime) && bodyFields.chat_template_kwargs !== undefined) {
		delete bodyFields.chat_template_kwargs;
		omittedParameters.push("chat_template_kwargs");
	}

	return {
		bodyFields,
		offReachable: translated.offReachable,
		obeyed: translated.obeyed,
		needsAnswerHeadroom: translated.needsAnswerHeadroom,
		omittedParameters: [...new Set([...omittedParameters, ...translated.omittedParameters])],
	};
}

/**
 * Whether a request on this route needs reasoning headroom inside `max_tokens`
 * so thinking cannot consume the entire answer budget.
 */
export function needsReasoningAnswerHeadroom(input: {
	reasoning: boolean;
	thinkingLevel: ThinkingLevel;
	mechanism?: ThinkingMechanism;
	offReachable?: ReasoningOffReachable;
}): boolean {
	if (!input.reasoning) return false;
	if (input.mechanism === "none") return false;
	if (input.thinkingLevel !== "off") return true;
	return input.mechanism === "always-on" || input.offReachable === "unattainable";
}
