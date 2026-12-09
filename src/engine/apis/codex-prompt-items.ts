// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Model, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import { isRecord } from "../../core/type-guards.js";

type Payload = Record<string, unknown>;

const namespaced = (tools: unknown[]): Payload[] => [{ type: "namespace", name: "functions", description: "", tools }];

/**
 * Declare every Codex tool in an `additional_tools` input item under the `functions` namespace, the shape Codex CLI
 * 0.159.1 sends (DF-0).
 *
 * Pi 1.8.0 already sends the system prompt as the first developer input item and, on models with `additional_tools`,
 * the initial tools as an item at the head of the input, both without a namespace. The Responses API never carries
 * top-level `tools` across `previous_response_id`, so the models Pi still gives top-level tools (gpt-5.4, gpt-5.5)
 * get them moved into a leading item as well: Pi's WebSocket continuation diffs the full body against the last one
 * and sends only the input past the stored prefix, so a leading item reaches the server once per connection.
 *
 * Measured on gpt-6-luna, 2026-10-30 (#423): the backend reuses its cache at item granularity and pays a changed
 * leading item in full from its first byte, which is why the session prompt stays frozen and posture, memory and
 * effort changes travel as later items. Terminal tools are introduced after the work history; they get the same
 * namespace so a handoff does not rename the callable tools.
 */
function namespaceCodexTools(payload: Payload): Payload {
	const input = payload.input;
	if (!Array.isArray(input)) return payload;
	const { tools, ...rest } = payload;
	const history = input.map((item: unknown) =>
		isRecord(item) &&
		item.type === "additional_tools" &&
		Array.isArray(item.tools) &&
		!item.tools.some((tool: unknown) => isRecord(tool) && tool.type === "namespace")
			? { ...item, tools: namespaced(item.tools) }
			: item,
	);
	if (!Array.isArray(tools) || tools.length === 0) return { ...payload, input: history };
	return {
		...rest,
		input: [{ type: "additional_tools", role: "developer", tools: namespaced(tools) }, ...history],
	};
}

/**
 * Pi keys a Codex WebSocket continuation on the session that also becomes
 * `prompt_cache_key`, so a body without one (no session id, cache retention
 * off) is a full request every call and keeps the stock shape. A body with one
 * has the same shape on either transport, so an SSE fallback or a cache
 * keepalive over HTTP reads the prefix the conversation's socket wrote.
 */
function codexCanContinue(payload: Payload): boolean {
	return typeof payload.prompt_cache_key === "string" && payload.prompt_cache_key.length > 0;
}

/** Run every caller patch first, then reshape the finished Codex body. */
export function withCodexPromptItems<T extends StreamOptions | SimpleStreamOptions>(
	model: Model<Api>,
	options: T | undefined,
): T | undefined {
	if (model.api !== "openai-codex-responses") return options;
	const previous = options?.onPayload;
	return {
		...options,
		onPayload: async (payload: unknown, currentModel: Model<Api>) => {
			const base = (await previous?.(payload, currentModel)) ?? payload;
			return isRecord(base) && codexCanContinue(base) ? namespaceCodexTools(base) : base;
		},
	} as T;
}
