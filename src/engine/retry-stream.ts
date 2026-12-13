// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";

interface RetryStreamOnceOptions {
	/**
	 * What to emit when `recover` throws: `"replace"` surfaces the recovery
	 * error's message as the final error (e.g. an OAuth refresh remedy), while
	 * `"keep"` falls back to the original stream error.
	 */
	onRecoverError?: "replace" | "keep";
}

/**
 * Give a stream that fails before emitting content one recovery attempt (#427).
 * Events of type `start` are held until either content arrives (passed through
 * with no retry) or a matching pre-content error arrives (retried once via
 * `recover`). Returning null from `recover` surfaces the original error.
 */
export function retryStreamOnce(
	source: AssistantMessageEventStream,
	matches: (error: AssistantMessage) => boolean,
	recover: () => AssistantMessageEventStream | null | Promise<AssistantMessageEventStream | null>,
	options: RetryStreamOnceOptions = {},
): AssistantMessageEventStream {
	const onRecoverError = options.onRecoverError ?? "replace";
	const output = createAssistantMessageEventStream();
	void (async () => {
		try {
			let held: AssistantMessageEvent[] | null = [];
			for await (const event of source) {
				if (held === null) {
					output.push(event);
					continue;
				}
				if (event.type === "start") {
					held.push(event);
					continue;
				}
				if (event.type === "error" && event.reason === "error" && matches(event.error)) {
					let retry: AssistantMessageEventStream | null = null;
					try {
						retry = await recover();
					} catch (error) {
						if (onRecoverError === "replace") {
							const errorMessage = error instanceof Error ? error.message : String(error);
							const failed: AssistantMessage = { ...event.error, stopReason: "error", errorMessage };
							for (const pending of held) output.push(pending);
							output.push({ type: "error", reason: "error", error: failed });
							await source.result().catch(() => undefined);
							output.end(failed);
							return;
						}
					}
					if (retry) {
						for await (const next of retry) output.push(next);
						output.end(await retry.result());
						return;
					}
				}
				for (const pending of held) output.push(pending);
				held = null;
				output.push(event);
			}
			if (held) for (const pending of held) output.push(pending);
			output.end(await source.result());
		} catch {
			// The wrapped streams settle through result(); a defect here must still
			// end the output so the agent loop never waits on a stream nobody closes.
			output.end(await source.result().catch(() => undefined));
		}
	})();
	return output;
}
