// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readDiffusionFrame } from "./apis/diffusion-frames.js";
import type { RelayStage } from "./stream-relay.js";

/** The first generated text, thinking or tool-call delta starts TTFT for main and worker calls alike (#434). */
export function hasAssistantGenerationDelta(update: unknown): boolean {
	if (typeof update !== "object" || update === null) return false;
	const event = update as { type?: unknown; delta?: unknown };
	return (
		event.type === "toolcall_start" ||
		// A diffusion frame empties its delta so accumulators see no append, but
		// it is still generated text: the first one is the call's first token.
		(event.type === "text_delta" && readDiffusionFrame(event) !== null) ||
		((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") &&
			typeof event.delta === "string" &&
			event.delta.length > 0)
	);
}

/** Marks the first generated delta without changing what the consumer reads (#434). */
export function firstTokenStage(
	mark: () => void,
	/** Called for every generated delta, the first included; only research delta capture passes it (#434). */
	each?: () => void,
): RelayStage {
	let seen = false;
	return {
		name: "firstToken",
		event(event) {
			if ((!seen || each) && hasAssistantGenerationDelta(event)) {
				if (!seen) mark();
				seen = true;
				each?.();
			}
			return event;
		},
	};
}
