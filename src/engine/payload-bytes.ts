// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { CacheMark } from "../core/telemetry/cache-marks.js";
import { cacheMarksOf, stampCacheMarks } from "../core/telemetry/cache-marks.js";
import { observeWireEffort, wireEffortOf } from "../core/telemetry/call-effort.js";
import type { RelayStage } from "./stream-relay.js";

/**
 * Under transport option B Pi serializes and sends the request, so the payload it hands its provider is the request
 * PanCode can see. Its size is taken once the call settles, off the send path, and rides the terminal message the way
 * the Codex transport observation does, so stream wrappers that copy the message keep it (#434). So does the prompt
 * cache key the body was sent under (Codex and Responses `prompt_cache_key`), which only the payload states. The
 * reasoning effort the request carried rides it too, for `call.settled` (FX-49), and on a main call the cache
 * breakpoints it carried.
 */
export function payloadBytesStage(
	_model: Model<Api>,
	/** Research capture's copy of the serialized payload, handed over once when the call ends (#434). */
	onSettled?: (serialized: string | undefined) => void,
	main = false,
): RelayStage {
	let payload: unknown;
	// Each payload a Pi provider hands over is a whole request, a retry included, so the last one names the effort sent
	// and one that names none sent none. A route whose requests are partial (Copilot sessions) claims its message and
	// stamps the effort itself.
	let effort: string | undefined;
	let requested = false;
	let marks: CacheMark[] = [];
	let handedOver = false;
	const remember = (message: AssistantMessage): void => {
		let serialized: string | undefined;
		if (requested) observeWireEffort(message, effort);
		if (requested && main) stampCacheMarks(message, marks);
		const cacheKey =
			payload !== null && typeof payload === "object"
				? (payload as { prompt_cache_key?: unknown }).prompt_cache_key
				: undefined;
		if (typeof cacheKey === "string" && cacheKey.length > 0)
			(message as AssistantMessage & { pancodePromptCacheKey?: string }).pancodePromptCacheKey = cacheKey;
		if (payload !== undefined) {
			try {
				serialized = JSON.stringify(payload);
				(message as AssistantMessage & { pancodeRequestBytes?: number }).pancodeRequestBytes =
					Buffer.byteLength(serialized);
			} catch {
				// A payload that cannot be serialized leaves the request size unobserved.
			}
		}
		payload = undefined;
		if (!handedOver) {
			handedOver = true;
			onSettled?.(serialized);
		}
	};
	return {
		name: "payload-bytes",
		options(options) {
			const onPayload = options?.onPayload;
			return {
				...options,
				onPayload: async (body: unknown, payloadModel: Model<Api>) => {
					const replacement = await onPayload?.(body, payloadModel);
					payload = replacement === undefined ? body : replacement;
					requested = true;
					effort = wireEffortOf(payload);
					if (main) marks = cacheMarksOf(payload);
					return replacement;
				},
			};
		},
		terminal(message, via) {
			if (via === "event" || via === "settled") remember(message);
			return undefined;
		},
		thrown(base, phase) {
			// Dispatch ran outside the old wrapper's try, so only throws while reading the stream are caught here.
			return phase === "open" ? false : base;
		},
	};
}
