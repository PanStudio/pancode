// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Model } from "../../../engine/types.js";
import type { CapabilityFlags } from "./capability-flags.js";
import type {
	ConnectionCacheSettings,
	ConnectionLifecycle,
	LiteLLMConnectionSettings,
	LmStudioConnectionSettings,
	OllamaConnectionSettings,
} from "./connection-descriptor.js";
import type { LocalModelQuirks } from "./local-model-quirks.js";

/**
 * The route-control hints a live probe reports for a model. `applyModelCapabilityPatch` replaces the whole object on
 * every refresh, so a later probe that no longer reports a hint drops the earlier claim (#39).
 */
export type ProbedRouteHints = Pick<
	CapabilityFlags,
	| "thinkingControlRuntime"
	| "reasoningLevels"
	| "reasoningDefaultLevel"
	| "reasoningOffReachable"
	| "reasoningNumericEffort"
	| "reasoningBudgetCap"
	| "allowedOpenAIParams"
	| "chatTemplateKwargsAllowed"
	| "preserveThinking"
	| "toolCallArgumentsFormat"
	| "outputLimitSource"
	| "servedSamplingDefaults"
	| "recommendedSampling"
>;

/**
 * The facts PanCode hangs on a synthesized model (`model.pancode`): which connection and runtime serve it and how the
 * engine must treat that route. Every reader and writer shares this one declaration (#39). Nothing persists it or
 * sends it over the worker wire.
 */
export interface ModelRoute {
	connectionId?: string;
	runtimeId?: string;
	/**
	 * Present only when settings set the connection's lifecycle explicitly. An explicit "user-managed" forces the
	 * residency layer to observe-only; absent means the operator made no choice and PanCode manages by default.
	 */
	lifecycle?: ConnectionLifecycle;
	modelRouter?: boolean;
	family?: string;
	quirks?: LocalModelQuirks;
	cache?: ConnectionCacheSettings;
	mainThreadCacheRetention?: "long";
	lmstudio?: LmStudioConnectionSettings;
	litellm?: LiteLLMConnectionSettings;
	ollama?: OllamaConnectionSettings;
	lmstudioDefaultModel?: string;
	lmstudioReasoningOptions?: ReadonlyArray<string>;
	chatTemplateKwargsUnsupported?: boolean;
	nativeCompactionProtocol?: string;
	probed?: ProbedRouteHints;
}

/** A model carrying PanCode's route facts. */
export type RoutedModel<A extends Api = Api> = Model<A> & { pancode?: ModelRoute };
