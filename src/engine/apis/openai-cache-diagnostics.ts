// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { isRecord } from "../../core/type-guards.js";
import type { RelayStage } from "../stream-relay.js";
import type { ResponsesCacheDiagnostic } from "../types.js";

/** Diagnostics exist on the public Responses API for GPT-5.6 and later only; compatible servers need not accept them. */
function diagnosable(model: Model<Api>): boolean {
	if (model.api !== "openai-responses") return false;
	if (
		(model.compat as { supportsExplicitPromptCacheMode?: boolean } | undefined)?.supportsExplicitPromptCacheMode !== true
	)
		return false;
	try {
		return new URL(model.baseUrl).hostname === "api.openai.com";
	} catch {
		return false;
	}
}

/** The id of the last response this route gave in the submitted context, resumed turns included. */
function previousResponseId(model: Model<Api>, context: Context): string | undefined {
	for (let index = context.messages.length - 1; index >= 0; index -= 1) {
		const message = context.messages[index];
		if (message?.role !== "assistant") continue;
		return message.api === model.api && message.provider === model.provider ? message.responseId : undefined;
	}
	return undefined;
}

function diagnosticOf(value: unknown): ResponsesCacheDiagnostic | undefined {
	if (!isRecord(value) || typeof value.type !== "string") return undefined;
	const count = (field: unknown) =>
		typeof field === "number" && Number.isSafeInteger(field) && field >= 0 ? field : undefined;
	const missed = count(value.cache_missed_tokens);
	const reusable = count(value.comparison_reusable_tokens);
	return {
		provider: "openai",
		type: value.type,
		...(typeof value.reason === "string" ? { reason: value.reason } : {}),
		...(missed === undefined ? {} : { missedInputTokens: missed }),
		...(reusable === undefined ? {} : { comparisonReusableTokens: reusable }),
	};
}

/**
 * Ask the public Responses API why a request reused less of its prompt cache than the previous response of the same
 * conversation (PV-2, OI-3). The comparison id joins the cache options Pi built, and the verdict from
 * `response.completed` rides on the terminal message as `responsesCacheDiagnostic`. Asking costs nothing and never
 * changes caching or generation; a first request has no comparison and sends none.
 */
export function cacheDiagnosticStage(model: Model<Api>, context: Context): RelayStage | undefined {
	if (!diagnosable(model)) return undefined;
	const comparison = previousResponseId(model, context);
	if (comparison === undefined) return undefined;
	let diagnostic: ResponsesCacheDiagnostic | undefined;
	return {
		name: "openai-cache-diagnostics",
		options(options) {
			const onPayload = options?.onPayload;
			const onProviderStreamEvent = options?.onProviderStreamEvent;
			return {
				...options,
				onPayload: async (payload: unknown, currentModel: Model<Api>) => {
					const base = (await onPayload?.(payload, currentModel)) ?? payload;
					if (!isRecord(base)) return base;
					const cacheOptions = isRecord(base.prompt_cache_options) ? base.prompt_cache_options : {};
					return { ...base, prompt_cache_options: { ...cacheOptions, comparison_response_id: comparison } };
				},
				onProviderStreamEvent: async (event: unknown, eventModel: Model<Api>) => {
					if (isRecord(event) && event.type === "response.completed" && isRecord(event.response))
						diagnostic = diagnosticOf(event.response.prompt_cache_diagnostics);
					await onProviderStreamEvent?.(event, eventModel);
				},
			};
		},
		terminal(message, via) {
			if (via === "event" && diagnostic !== undefined) {
				(message as AssistantMessage & { responsesCacheDiagnostic?: ResponsesCacheDiagnostic }).responsesCacheDiagnostic =
					diagnostic;
			}
			return undefined;
		},
	};
}
